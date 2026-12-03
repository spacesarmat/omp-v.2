import SwiftUI

/// Главный экран iPhone и iPad.
///
/// Общий мобильный шаблон (тот же, что в Android-приложении): заголовок,
/// вертикальный список рядов, горизонтальная прокрутка карточек. На iPad
/// (regular width) шаблон не меняется — масштабируются отступы и карточки
/// на OmpTokens.Layout.tabletScale.
struct HomeView: View {
    let rows: [Row]

    @Environment(\.horizontalSizeClass) private var horizontalSizeClass

    private var scale: CGFloat {
        horizontalSizeClass == .regular ? OmpTokens.OmpLayout.tabletScale : 1
    }

    var body: some View {
        ScrollView(.vertical, showsIndicators: false) {
            VStack(alignment: .leading, spacing: OmpTokens.OmpLayout.rowGap * scale) {
                header

                ForEach(rows) { row in
                    RowView(row: row, scale: scale)
                }
            }
            .padding(.horizontal, OmpTokens.OmpLayout.screenPadding * scale)
            .padding(.top, OmpTokens.OmpSpace.s5 * scale)
            .padding(.bottom, OmpTokens.OmpSpace.s6 * scale)
        }
        .background(OmpTheme.background.ignoresSafeArea())
    }

    private var header: some View {
        VStack(alignment: .leading, spacing: OmpTokens.OmpSpace.s1) {
            Text("OMP")
                .font(.system(size: OmpTokens.OmpFont.sizeXl, weight: .bold))
                .foregroundColor(OmpTheme.text)

            Text("Кино, сериалы и ТВ — в одном месте")
                .font(.system(size: OmpTokens.OmpFont.sizeSm))
                .foregroundColor(OmpTheme.textMuted)
        }
    }
}

/// Ряд карточек: подпись + горизонтальная лента.
private struct RowView: View {
    let row: Row
    let scale: CGFloat

    var body: some View {
        VStack(alignment: .leading, spacing: OmpTokens.OmpSpace.s2) {
            Text(row.title)
                .font(.system(size: OmpTokens.OmpFont.sizeLg, weight: .medium))
                .foregroundColor(OmpTheme.text)

            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: OmpTokens.OmpSpace.s3) {
                    ForEach(row.items) { item in
                        CardView(item: item, scale: scale)
                    }
                }
                .padding(.vertical, OmpTokens.OmpSpace.s1)
            }
        }
    }
}

/// Карточка контента: градиент, название, подпись и бейдж.
private struct CardView: View {
    let item: Title
    let scale: CGFloat

    var body: some View {
        ZStack(alignment: .topTrailing) {
            LinearGradient(
                colors: [OmpTheme.surfaceRaised, OmpTheme.surface],
                startPoint: .topLeading,
                endPoint: .bottomTrailing
            )

            VStack(alignment: .leading, spacing: 2) {
                Spacer(minLength: 0)

                Text(item.name)
                    .font(.system(size: OmpTokens.OmpFont.sizeSm, weight: .medium))
                    .foregroundColor(OmpTheme.text)
                    .lineLimit(1)

                Text(item.subtitle)
                    .font(.system(size: OmpTokens.OmpFont.sizeXs))
                    .foregroundColor(OmpTheme.textMuted)
                    .lineLimit(1)
            }
            .padding(OmpTokens.OmpSpace.s3 * scale)
            .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .bottomLeading)

            if let badge = item.badge {
                Text(badge)
                    .font(.system(size: OmpTokens.OmpFont.sizeXs, weight: .bold))
                    .foregroundColor(Color(uiColor: OmpTokens.OmpColor.bg))
                    .padding(.horizontal, OmpTokens.OmpSpace.s2)
                    .padding(.vertical, 2)
                    .background(OmpTheme.accent)
                    .cornerRadius(OmpTokens.OmpRadius.sm)
                    .padding(OmpTokens.OmpSpace.s2 * scale)
            }
        }
        .frame(
            width: OmpTokens.OmpLayout.cardWidth * scale,
            height: OmpTokens.OmpLayout.cardHeight * scale
        )
        .clipShape(RoundedRectangle(cornerRadius: OmpTokens.OmpRadius.md))
        .overlay(
            RoundedRectangle(cornerRadius: OmpTokens.OmpRadius.md)
                .stroke(OmpTheme.border, lineWidth: 1)
        )
    }
}
