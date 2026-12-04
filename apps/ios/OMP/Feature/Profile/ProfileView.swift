import SwiftUI

/// Profile screen: avatar placeholder (no images in the template), name, a list of
/// items (About the app, Settings, Log out) and the app version from build info —
/// never a literal in code (mirrors ProfileScreen.kt).
struct ProfileView: View {
    let navigator: Navigator

    @Environment(\.horizontalSizeClass) private var horizontalSizeClass

    private var scale: CGFloat {
        horizontalSizeClass == .regular ? OmpTokens.OmpLayout.tabletScale : 1
    }

    var body: some View {
        VStack(alignment: .leading, spacing: OmpTokens.OmpLayout.rowGap * scale) {
            HStack(alignment: .center, spacing: OmpTokens.OmpSpace.s3 * scale) {
                // avatar placeholder: token surface, no image assets
                Circle()
                    .fill(OmpTheme.surfaceRaised)
                    .frame(
                        width: OmpTokens.OmpSpace.s7 * scale,
                        height: OmpTokens.OmpSpace.s7 * scale
                    )

                VStack(alignment: .leading, spacing: OmpTokens.OmpSpace.s1) {
                    Text(S.profileName())
                        .font(OmpTheme.title())
                        .foregroundColor(OmpTheme.text)

                    Text("\(S.profileVersionLabel()) \(appVersion)")
                        .font(OmpTheme.label())
                        .foregroundColor(OmpTheme.textMuted)
                }

                Spacer(minLength: 0)
            }

            SectionHeader(title: S.profileAppTitle(), scale: scale)
            profileItem(S.profileAppText())

            SectionHeader(title: S.profileSettingsTitle(), scale: scale)
            profileItem(S.profileSettingsText())

            SectionHeader(title: S.profileExitTitle(), scale: scale)
            profileItem(S.profileExitText())
        }
        .padding(.horizontal, OmpTokens.OmpLayout.screenPadding * scale)
        .padding(.top, OmpTokens.OmpSpace.s5 * scale)
        .padding(.bottom, OmpTokens.OmpSpace.s6 * scale)
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    private func profileItem(_ text: String) -> some View {
        Text(text)
            .font(OmpTheme.body())
            .foregroundColor(OmpTheme.textMuted)
            .frame(maxWidth: .infinity, alignment: .leading)
    }

    /// Version injected by the build (project.yml MARK: - Build info); "dev" when absent.
    private var appVersion: String {
        let raw = Bundle.main.object(forInfoDictionaryKey: "OMPBuildVersion")
        guard let value = raw as? String, !value.isEmpty else { return "dev" }
        return value
    }
}
