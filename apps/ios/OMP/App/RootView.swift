import SwiftUI

/// Корневое представление: показывает стартовый экран из реестра модулей.
///
/// Как и MainActivity в Android-приложении, этот файл не знает, какие экраны
/// существуют: их регистрируют модули через FeatureHost.
struct RootView: View {
    private let host: FeatureHost

    init(container: AppContainer) {
        self.host = container.moduleHost
    }

    var body: some View {
        ZStack {
            OmpTheme.background.ignoresSafeArea()

            if let screen = host.startScreen() {
                screen
            } else {
                Text("Нет зарегистрированных экранов")
                    .foregroundColor(OmpTheme.text)
            }
        }
        .preferredColorScheme(.dark)
    }
}
