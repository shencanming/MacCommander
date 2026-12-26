import Foundation

if CommandLine.arguments.count > 1 && DesktopHelper.supportedModes.contains(CommandLine.arguments[1]) {
    DesktopHelper.run(arguments: CommandLine.arguments)
}

MacCommanderApp.main()
