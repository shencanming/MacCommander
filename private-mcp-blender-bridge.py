"""Private MCP bridge for a running Blender session.

Private MCP writes authenticated requests into a per-process file queue. Blender
polls that queue on its main thread through bpy.app.timers, so no TCP port or
socket permission is required. The same file can be loaded as an addon or with
Blender's --python flag.
"""

from __future__ import annotations

import base64
import contextlib
import hashlib
import hmac
import io
import json
import os
import secrets
import shutil
import sys
import threading
import time
import traceback
from datetime import datetime, timezone
from pathlib import Path

try:
    import bpy
except ImportError:  # Allows a plain Python syntax check outside Blender.
    bpy = None


bl_info = {
    "name": "Private MCP Blender Bridge",
    "author": "Private MCP",
    "version": (0, 1, 0),
    "blender": (4, 2, 0),
    "location": "Background bridge; no UI required",
    "description": "Loopback bridge for Private MCP Blender control",
    "category": "System",
}

BRIDGE_VERSION = "0.1.0"
PROTOCOL_VERSION = 1

_bridge = None
_bridge_lock = threading.Lock()
_last_queue_cleanup = 0.0


class _ActionError(RuntimeError):
    def __init__(self, message, details):
        super().__init__(message)
        self.details = details


def _now():
    return datetime.now(timezone.utc).isoformat()


def _data_dir():
    configured = os.environ.get("PRIVATE_MCP_DATA_DIR")
    if configured:
        return Path(configured).expanduser()
    return Path.home() / "Library" / "Application Support" / "Private MCP"


def _runtime_path():
    return _data_dir() / "blender-bridge-runtime.json"


def _capture_dir():
    path = _data_dir() / "blender-captures"
    path.mkdir(parents=True, exist_ok=True, mode=0o700)
    return path


def _allowed_roots():
    roots = []
    config_path = _data_dir() / "agent.json"
    try:
        config = json.loads(config_path.read_text(encoding="utf-8"))
        configured = config.get("macAllowedRoots")
        if isinstance(configured, list):
            roots = [item for item in configured if isinstance(item, str) and item]
    except (FileNotFoundError, OSError, ValueError, TypeError):
        pass
    if not roots:
        roots = [str(Path.home()), "/Users/Shared"]
    normalized = []
    for item in roots:
        try:
            normalized.append(str(Path(item).expanduser().resolve()))
        except OSError:
            continue
    return tuple(dict.fromkeys(normalized))


def _within(root, target):
    try:
        return os.path.commonpath([root, target]) == root
    except ValueError:
        return False


def _ensure_parent(path):
    parent = path.parent
    if not parent.exists():
        existing = parent
        while not existing.exists() and existing != existing.parent:
            existing = existing.parent
        if not any(_within(root, str(existing.resolve())) for root in _allowed_roots()):
            raise ValueError("Path is outside the configured Blender allowed roots.")
        parent.mkdir(parents=True, exist_ok=True, mode=0o700)


def _resolve_path(value, *, write=False):
    if not isinstance(value, str) or not value.strip():
        raise ValueError("A non-empty path is required.")
    target = Path(value).expanduser()
    if not target.is_absolute():
        raise ValueError("Blender paths must be absolute.")
    if write:
        _ensure_parent(target)
        if target.is_symlink():
            raise ValueError("Refusing to write through a symlink.")
        parent = target.parent.resolve()
        resolved = parent / target.name
    else:
        resolved = target.resolve(strict=True)
    roots = _allowed_roots()
    if not any(_within(root, str(resolved)) for root in roots):
        raise ValueError("Path is outside the configured Blender allowed roots.")
    return resolved


def _jsonable(value, depth=0):
    if depth > 8:
        return repr(value)
    if value is None or isinstance(value, (bool, int, float, str)):
        return value
    if isinstance(value, bytes):
        return {"base64": base64.b64encode(value).decode("ascii")}
    if isinstance(value, (list, tuple)):
        return [_jsonable(item, depth + 1) for item in value]
    if isinstance(value, dict):
        return {str(key): _jsonable(item, depth + 1) for key, item in value.items()}
    if hasattr(value, "to_list"):
        try:
            return _jsonable(value.to_list(), depth + 1)
        except Exception:
            pass
    return repr(value)


def _scene_summary():
    scene = bpy.context.scene
    render = scene.render
    return {
        "scene": scene.name,
        "filepath": bpy.data.filepath or None,
        "dirty": bool(bpy.data.is_dirty),
        "objectCount": len(bpy.data.objects),
        "collectionCount": len(bpy.data.collections),
        "materialCount": len(bpy.data.materials),
        "frame": scene.frame_current,
        "frameStart": scene.frame_start,
        "frameEnd": scene.frame_end,
        "fps": scene.render.fps,
        "renderEngine": render.engine,
        "resolution": [render.resolution_x, render.resolution_y],
        "resolutionPercentage": render.resolution_percentage,
        "mode": bpy.context.mode,
        "selected": [obj.name for obj in bpy.context.selected_objects[:50]],
    }


def _object_summary(obj, detail=False):
    data = {
        "name": obj.name,
        "type": obj.type,
        "parent": obj.parent.name if obj.parent else None,
        "hideViewport": bool(obj.hide_viewport),
        "hideRender": bool(obj.hide_render),
        "location": _jsonable(obj.location),
        "rotationEuler": _jsonable(obj.rotation_euler),
        "scale": _jsonable(obj.scale),
        "dimensions": _jsonable(obj.dimensions),
        "data": obj.data.name if getattr(obj, "data", None) else None,
        "materials": [
            slot.material.name
            for slot in getattr(obj, "material_slots", [])
            if slot.material
        ],
    }
    if detail:
        data.update(
            {
                "modifiers": [
                    {"name": item.name, "type": item.type}
                    for item in getattr(obj, "modifiers", [])
                ],
                "constraints": [
                    {"name": item.name, "type": item.type}
                    for item in getattr(obj, "constraints", [])
                ],
                "customProperties": {
                    key: _jsonable(value)
                    for key, value in getattr(obj, "items", lambda: [])()
                    if not key.startswith("_")
                },
            }
        )
    return data


def _query(params):
    kind = str(params.get("kind") or "scene").lower()
    limit = max(1, min(int(params.get("limit") or 100), 500))
    if kind == "scene":
        return _scene_summary()
    if kind == "objects":
        return {
            "objects": [_object_summary(obj) for obj in list(bpy.data.objects)[:limit]],
            "total": len(bpy.data.objects),
            "truncated": len(bpy.data.objects) > limit,
        }
    if kind == "object":
        name = params.get("name")
        if not isinstance(name, str) or not name:
            raise ValueError("object query requires name.")
        obj = bpy.data.objects.get(name)
        if obj is None:
            raise ValueError("Blender object not found: " + name)
        return _object_summary(obj, detail=True)
    if kind == "selected":
        objects = list(bpy.context.selected_objects)[:limit]
        return {
            "objects": [_object_summary(obj, detail=True) for obj in objects],
            "total": len(bpy.context.selected_objects),
            "truncated": len(bpy.context.selected_objects) > limit,
        }
    if kind == "collections":
        return {
            "collections": [
                {
                    "name": collection.name,
                    "objects": [obj.name for obj in collection.objects[:limit]],
                    "children": [child.name for child in collection.children[:limit]],
                }
                for collection in list(bpy.data.collections)[:limit]
            ],
            "total": len(bpy.data.collections),
            "truncated": len(bpy.data.collections) > limit,
        }
    if kind == "materials":
        return {
            "materials": [
                {
                    "name": material.name,
                    "users": material.users,
                    "diffuseColor": _jsonable(material.diffuse_color),
                }
                for material in list(bpy.data.materials)[:limit]
            ],
            "total": len(bpy.data.materials),
            "truncated": len(bpy.data.materials) > limit,
        }
    raise ValueError("Unsupported Blender query kind: " + kind)


def _exec(params):
    code = params.get("code")
    if not isinstance(code, str) or not code.strip():
        raise ValueError("exec requires non-empty code.")
    if len(code.encode("utf-8")) > 200_000:
        raise ValueError("exec code exceeds 200 KiB.")
    undo_pushed = False
    if params.get("undo", True):
        try:
            bpy.ops.ed.undo_push(message="Private MCP exec")
            undo_pushed = True
        except Exception:
            pass
    namespace = {
        "__name__": "__private_mcp_blender__",
        "bpy": bpy,
        "context": bpy.context,
        "scene": bpy.context.scene,
        "_result": None,
    }
    stdout = io.StringIO()
    stderr = io.StringIO()
    error = None
    try:
        with contextlib.redirect_stdout(stdout), contextlib.redirect_stderr(stderr):
            exec(compile(code, "<private-mcp-blender>", "exec"), namespace, namespace)
    except Exception as exc:
        error = traceback.format_exc(limit=20)
        raise _ActionError(
            "Blender exec raised " + type(exc).__name__ + ": " + str(exc),
            {
                "stdout": stdout.getvalue()[-64_000:],
                "stderr": stderr.getvalue()[-64_000:],
                "result": _jsonable(namespace.get("_result")),
                "error": error,
                "undoPushed": undo_pushed,
            },
        ) from exc
    return {
        "stdout": stdout.getvalue()[-64_000:],
        "stderr": stderr.getvalue()[-64_000:],
        "result": _jsonable(namespace.get("_result")),
        "error": error,
        "undoPushed": undo_pushed,
    }


def _file_metadata(path):
    stat = path.stat()
    digest = hashlib.sha256(path.read_bytes()).hexdigest()
    return {
        "path": str(path),
        "bytes": stat.st_size,
        "sha256": digest,
    }


def _render(params):
    scene = bpy.context.scene
    render = scene.render
    output = params.get("outputPath")
    if not output:
        output = str(_capture_dir() / ("render-" + datetime.now().strftime("%Y%m%d-%H%M%S") + ".png"))
    target = _resolve_path(output, write=True)
    if target.suffix.lower() not in (".png", ".jpg", ".jpeg"):
        raise ValueError("render output must be .png, .jpg, or .jpeg.")
    frame = int(params.get("frame", scene.frame_current))
    if frame < scene.frame_start or frame > scene.frame_end:
        raise ValueError("render frame is outside the scene frame range.")
    old = {
        "frame": scene.frame_current,
        "filepath": render.filepath,
        "format": render.image_settings.file_format,
        "x": render.resolution_x,
        "y": render.resolution_y,
        "percentage": render.resolution_percentage,
        "engine": render.engine,
    }
    samples = None
    try:
        scene.frame_set(frame)
        render.filepath = str(target)
        render.image_settings.file_format = "PNG" if target.suffix.lower() == ".png" else "JPEG"
        if params.get("resolutionX"):
            render.resolution_x = int(params["resolutionX"])
        if params.get("resolutionY"):
            render.resolution_y = int(params["resolutionY"])
        if params.get("resolutionPercentage"):
            render.resolution_percentage = int(params["resolutionPercentage"])
        if params.get("engine"):
            render.engine = str(params["engine"])
        if params.get("samples") and hasattr(scene, "cycles"):
            samples = scene.cycles.samples
            scene.cycles.samples = int(params["samples"])
        bpy.ops.render.render(write_still=True)
        rendered_image = bpy.data.images.get("Render Result")
        if (
            rendered_image is not None
            and len(rendered_image.size) == 2
            and rendered_image.size[0] > 0
            and rendered_image.size[1] > 0
        ):
            width, height = rendered_image.size
        else:
            width = round(render.resolution_x * render.resolution_percentage / 100)
            height = round(render.resolution_y * render.resolution_percentage / 100)
    finally:
        scene.frame_set(old["frame"])
        render.filepath = old["filepath"]
        render.image_settings.file_format = old["format"]
        render.resolution_x = old["x"]
        render.resolution_y = old["y"]
        render.resolution_percentage = old["percentage"]
        render.engine = old["engine"]
        if samples is not None:
            scene.cycles.samples = samples
    if not target.exists():
        raise RuntimeError("Blender did not create the render output.")
    return {**_file_metadata(target), "frame": frame, "width": width, "height": height}


def _save(params):
    requested = params.get("path")
    current = bpy.data.filepath or None
    if not requested and not current:
        raise ValueError("save requires path when the current .blend has not been saved.")
    target = _resolve_path(requested or current, write=True)
    if target.suffix.lower() != ".blend":
        raise ValueError("save target must end in .blend.")
    backup = None
    if target.exists() and params.get("backup", True):
        backup = target.with_name(target.name + ".private-mcp-backup-" + datetime.now().strftime("%Y%m%d-%H%M%S"))
        shutil.copy2(target, backup)
    if params.get("saveAs") or requested:
        bpy.ops.wm.save_as_mainfile(filepath=str(target), check_existing=False)
    else:
        bpy.ops.wm.save_mainfile()
    return {
        "path": str(target),
        "backup": str(backup) if backup else None,
        "bytes": target.stat().st_size,
        "sha256": hashlib.sha256(target.read_bytes()).hexdigest(),
        "dirty": bool(bpy.data.is_dirty),
    }


def _export(params):
    output = params.get("outputPath")
    if not output:
        raise ValueError("export requires outputPath.")
    target = _resolve_path(output, write=True)
    fmt = str(params.get("format") or target.suffix.lstrip(".") or "glb").lower()
    selected = bool(params.get("selected", False))
    if fmt in ("glb", "gltf"):
        bpy.ops.export_scene.gltf(
            filepath=str(target),
            export_format="GLB" if fmt == "glb" else "GLTF_SEPARATE",
            use_selection=selected,
        )
    elif fmt == "fbx":
        bpy.ops.export_scene.fbx(filepath=str(target), use_selection=selected)
    elif fmt in ("usd", "usdc", "usdz"):
        try:
            bpy.ops.wm.usd_export(filepath=str(target), selected_objects_only=selected)
        except TypeError:
            bpy.ops.wm.usd_export(filepath=str(target))
    elif fmt == "obj":
        bpy.ops.wm.obj_export(filepath=str(target), export_selected_objects=selected)
    else:
        raise ValueError("Unsupported export format: " + fmt)
    if not target.exists():
        raise RuntimeError("Blender did not create the export output.")
    return {**_file_metadata(target), "format": fmt, "selected": selected}


def _screenshot(params):
    output = params.get("path")
    if not output:
        output = str(_capture_dir() / ("viewport-" + datetime.now().strftime("%Y%m%d-%H%M%S") + ".png"))
    target = _resolve_path(output, write=True)
    if target.suffix.lower() != ".png":
        raise ValueError("screenshot output must end in .png.")
    scene = bpy.context.scene
    render = scene.render
    old_filepath = render.filepath
    old_format = render.image_settings.file_format
    try:
        render.filepath = str(target)
        render.image_settings.file_format = "PNG"
        if bpy.app.background:
            bpy.ops.render.render(write_still=True)
        else:
            try:
                bpy.ops.render.opengl(write_still=True, view_context=True)
            except TypeError:
                bpy.ops.render.opengl(write_still=True)
    finally:
        render.filepath = old_filepath
        render.image_settings.file_format = old_format
    if not target.exists():
        raise RuntimeError("Blender did not create the screenshot.")
    return {
        **_file_metadata(target),
        "dataBase64": base64.b64encode(target.read_bytes()).decode("ascii"),
        "width": render.resolution_x,
        "height": render.resolution_y,
    }


def _open(params):
    path = params.get("path")
    target = _resolve_path(path)
    if target.suffix.lower() != ".blend":
        raise ValueError("open target must end in .blend.")
    bpy.ops.wm.open_mainfile(filepath=str(target))
    return {"opened": str(target), **_scene_summary()}


def _transform(params):
    import math
    name = params.get("name")
    obj = bpy.data.objects.get(name) if isinstance(name, str) else None
    if obj is None:
        raise ValueError("Object not found: " + str(name))
    loc = params.get("location")
    if isinstance(loc, (list, tuple)) and len(loc) == 3:
        obj.location = tuple(float(v) for v in loc)
    rot_deg = params.get("rotationDegrees")
    if isinstance(rot_deg, (list, tuple)) and len(rot_deg) == 3:
        obj.rotation_euler = tuple(math.radians(float(v)) for v in rot_deg)
    scale = params.get("scale")
    if isinstance(scale, (list, tuple)) and len(scale) == 3:
        obj.scale = tuple(float(v) for v in scale)
    if "visible" in params and isinstance(params["visible"], bool):
        obj.hide_viewport = not params["visible"]
        obj.hide_render = not params["visible"]
    bpy.context.view_layer.update()
    return {
        "name": obj.name,
        "location": [round(v, 4) for v in obj.location],
        "rotationDegrees": [round(math.degrees(v), 2) for v in obj.rotation_euler],
        "scale": [round(v, 4) for v in obj.scale],
        "visible": not obj.hide_viewport,
    }


def _set_material(params):
    name = params.get("name")
    obj = bpy.data.objects.get(name) if isinstance(name, str) else None
    if obj is None or not hasattr(obj.data, "materials"):
        raise ValueError("Mesh/material object not found: " + str(name))
    mat_name = params.get("materialName") or (obj.name + "_Mat")
    mat = bpy.data.materials.get(mat_name) or bpy.data.materials.new(name=mat_name)
    mat.use_nodes = True
    bsdf = next((n for n in mat.node_tree.nodes if n.type == "BSDF_PRINCIPLED"), None)
    if bsdf is not None:
        color = params.get("baseColor")
        if isinstance(color, (list, tuple)) and len(color) in (3, 4):
            rgba = [float(c) for c in color] + ([1.0] if len(color) == 3 else [])
            bsdf.inputs["Base Color"].default_value = tuple(rgba)
        if "metallic" in params and params["metallic"] is not None:
            bsdf.inputs["Metallic"].default_value = max(0.0, min(1.0, float(params["metallic"])))
        if "roughness" in params and params["roughness"] is not None:
            bsdf.inputs["Roughness"].default_value = max(0.0, min(1.0, float(params["roughness"])))
    if len(obj.data.materials) == 0:
        obj.data.materials.append(mat)
    else:
        obj.data.materials[0] = mat
    return {"object": obj.name, "material": mat.name}


def _camera_look_at(params):
    from mathutils import Vector
    cam = bpy.context.scene.camera
    if cam is None:
        raise ValueError("No active camera in scene.")
    loc = params.get("location")
    if isinstance(loc, (list, tuple)) and len(loc) == 3:
        cam.location = Vector(tuple(float(v) for v in loc))
    target_vec = None
    target_name = params.get("targetObject")
    if isinstance(target_name, str) and target_name:
        target_obj = bpy.data.objects.get(target_name)
        if target_obj is None:
            raise ValueError("Target object not found: " + target_name)
        target_vec = target_obj.matrix_world.translation.copy()
    else:
        tgt = params.get("target")
        if isinstance(tgt, (list, tuple)) and len(tgt) == 3:
            target_vec = Vector(tuple(float(v) for v in tgt))
    if target_vec is not None:
        direction = target_vec - cam.location
        cam.rotation_euler = direction.to_track_quat("-Z", "Y").to_euler()
    bpy.context.view_layer.update()
    return {
        "camera": cam.name,
        "location": [round(v, 4) for v in cam.location],
        "target": [round(v, 4) for v in target_vec] if target_vec is not None else None,
    }


def _execute_action(action, params):
    if bpy is None:
        raise RuntimeError("This script must run inside Blender.")
    if action == "status":
        return {
            "bridgeVersion": BRIDGE_VERSION,
            "protocolVersion": PROTOCOL_VERSION,
            "blenderVersion": bpy.app.version_string,
            "pythonVersion": sys.version.split()[0],
            "background": bool(bpy.app.background),
            "allowedRoots": list(_allowed_roots()),
            **_scene_summary(),
        }
    if action == "query":
        return _query(params)
    if action == "exec":
        return _exec(params)
    if action == "render":
        return _render(params)
    if action == "save":
        return _save(params)
    if action == "export":
        return _export(params)
    if action == "screenshot":
        return _screenshot(params)
    if action == "open":
        return _open(params)
    if action == "transform":
        return _transform(params)
    if action == "set_material":
        return _set_material(params)
    if action == "camera_look_at":
        return _camera_look_at(params)
    if action == "shutdown":
        if _bridge is not None:
            _bridge.stop_event.set()
        return {"stopping": True}
    raise ValueError("Unsupported Blender action: " + str(action))


def _pump():
    global _last_queue_cleanup
    if _bridge is None:
        return None
    now = time.time()
    if now - _last_queue_cleanup >= 5:
        _last_queue_cleanup = now
        for directory, max_age in ((_bridge.responses_dir, 300), (_bridge.requests_dir, 300)):
            try:
                for path in directory.iterdir():
                    try:
                        if now - path.stat().st_mtime > max_age:
                            path.unlink()
                    except FileNotFoundError:
                        pass
            except FileNotFoundError:
                pass
    try:
        names = sorted(os.listdir(_bridge.requests_dir))
    except FileNotFoundError:
        return 0.05
    for name in names:
        if not name.endswith(".json"):
            continue
        request_path = _bridge.requests_dir / name
        try:
            request = json.loads(request_path.read_text(encoding="utf-8"))
            if not hmac.compare_digest(str(request.get("token") or ""), _bridge.token):
                raise ValueError("unauthorized bridge request")
            timeout_ms = int(request.get("timeoutMs") or 30_000)
            created_at = request.get("createdAt")
            try:
                created = datetime.fromisoformat(str(created_at).replace("Z", "+00:00")).timestamp()
            except (TypeError, ValueError):
                created = request_path.stat().st_mtime
            if time.time() - created > max(5, timeout_ms / 1000 + 10):
                request_path.unlink(missing_ok=True)
                continue
            request_id = request.get("id")
            if not isinstance(request_id, str) or not request_id:
                raise ValueError("request id is required")
            action = request.get("action")
            params = request.get("params") or {}
            started = time.monotonic()
            _bridge.write_status(busy=True, current_job_id=request_id, current_action=action, started_at=_now())
            try:
                data = _execute_action(action, params)
                result = {
                    "ok": True,
                    "action": action,
                    "data": _jsonable(data),
                    "durationMs": round((time.monotonic() - started) * 1000, 2),
                    "bridgeVersion": BRIDGE_VERSION,
                }
            except _ActionError as exc:
                result = {
                    "ok": False,
                    "action": action,
                    "error": str(exc),
                    "data": _jsonable(exc.details),
                    "traceback": traceback.format_exc(limit=12),
                    "durationMs": round((time.monotonic() - started) * 1000, 2),
                    "bridgeVersion": BRIDGE_VERSION,
                }
            except Exception as exc:
                result = {
                    "ok": False,
                    "action": action,
                    "error": str(exc),
                    "traceback": traceback.format_exc(limit=12),
                    "durationMs": round((time.monotonic() - started) * 1000, 2),
                    "bridgeVersion": BRIDGE_VERSION,
                }
            response_path = _bridge.responses_dir / (request_id + ".json")
            temporary = response_path.with_name(response_path.name + ".tmp")
            temporary.write_text(json.dumps(result, ensure_ascii=False), encoding="utf-8")
            os.chmod(temporary, 0o600)
            os.replace(temporary, response_path)
            request_path.unlink(missing_ok=True)
            _bridge.write_status(busy=False, last_job_id=request_id, last_action=action, last_duration_ms=result.get("durationMs"), last_ok=result.get("ok"))
        except FileNotFoundError:
            continue
        except Exception:
            try:
                request_path.unlink()
            except FileNotFoundError:
                pass
    return 0.05


class _Bridge:
    def __init__(self):
        self.stop_event = threading.Event()
        self.token = secrets.token_urlsafe(32)
        self.queue_dir = None
        self.requests_dir = None
        self.responses_dir = None
        self.status_path = None

    def write_status(self, busy=False, current_job_id=None, current_action=None, started_at=None, last_job_id=None, last_action=None, last_duration_ms=None, last_ok=None):
        if self.status_path is None:
            return
        payload = {
            "bridgeVersion": BRIDGE_VERSION,
            "protocolVersion": PROTOCOL_VERSION,
            "pid": os.getpid(),
            "busy": bool(busy),
            "currentJobId": current_job_id,
            "currentAction": current_action,
            "jobStartedAt": started_at,
            "lastJobId": last_job_id,
            "lastAction": last_action,
            "lastDurationMs": last_duration_ms,
            "lastOk": last_ok,
            "blenderVersion": bpy.app.version_string if bpy else None,
            "background": bool(bpy.app.background) if bpy else True,
            "scenePath": bpy.data.filepath if bpy else None,
            "updatedAt": _now(),
        }
        tmp = self.status_path.with_name(self.status_path.name + ".tmp")
        try:
            tmp.write_text(json.dumps(payload, ensure_ascii=False), encoding="utf-8")
            os.chmod(tmp, 0o600)
            os.replace(tmp, self.status_path)
        except Exception:
            pass

    def start(self):
        _data_dir().mkdir(parents=True, exist_ok=True, mode=0o700)
        self.queue_dir = _data_dir() / ("blender-bridge-" + str(os.getpid()))
        self.requests_dir = self.queue_dir / "requests"
        self.responses_dir = self.queue_dir / "responses"
        self.status_path = self.queue_dir / "bridge-status.json"
        self.requests_dir.mkdir(parents=True, exist_ok=True, mode=0o700)
        self.responses_dir.mkdir(parents=True, exist_ok=True, mode=0o700)
        os.chmod(self.queue_dir, 0o700)
        os.chmod(self.requests_dir, 0o700)
        os.chmod(self.responses_dir, 0o700)
        self.write_status(busy=False)
        runtime = {
            "version": BRIDGE_VERSION,
            "protocolVersion": PROTOCOL_VERSION,
            "transport": "file",
            "queueDir": str(self.queue_dir),
            "token": self.token,
            "pid": os.getpid(),
            "startedAt": _now(),
            "blenderVersion": bpy.app.version_string if bpy else None,
            "scenePath": bpy.data.filepath if bpy else None,
            "allowedRoots": list(_allowed_roots()),
        }
        _data_dir().mkdir(parents=True, exist_ok=True, mode=0o700)
        runtime_path = _runtime_path()
        temporary = runtime_path.with_name(runtime_path.name + ".tmp")
        temporary.write_text(json.dumps(runtime, ensure_ascii=False), encoding="utf-8")
        os.chmod(temporary, 0o600)
        os.replace(temporary, runtime_path)
        os.chmod(runtime_path, 0o600)

    def stop(self):
        self.stop_event.set()
        try:
            _runtime_path().unlink()
        except FileNotFoundError:
            pass
        if self.queue_dir is not None:
            shutil.rmtree(self.queue_dir, ignore_errors=True)


def start_bridge(*, block=False):
    global _bridge
    with _bridge_lock:
        if _bridge is not None:
            return {
                "ok": True,
                "alreadyRunning": True,
                "queueDir": str(_bridge.queue_dir),
                "bridgeVersion": BRIDGE_VERSION,
            }
        _bridge = _Bridge()
        _bridge.start()
        if bpy is not None and not bpy.app.background:
            bpy.app.timers.register(_pump, first_interval=0.05, persistent=True)
        result = {
            "ok": True,
            "queueDir": str(_bridge.queue_dir),
            "bridgeVersion": BRIDGE_VERSION,
            "background": bool(bpy.app.background) if bpy else False,
        }
    if block and bpy is not None and bpy.app.background:
        while not _bridge.stop_event.is_set():
            _pump()
            time.sleep(0.05)
        stop_bridge()
    return result


def stop_bridge():
    global _bridge
    with _bridge_lock:
        bridge = _bridge
        _bridge = None
    if bridge is not None:
        bridge.stop()


def register():
    start_bridge()


def unregister():
    stop_bridge()


if __name__ == "__main__":
    start_bridge(block=bool(bpy is not None and bpy.app.background))
