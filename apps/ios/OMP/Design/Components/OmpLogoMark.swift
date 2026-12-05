import SwiftUI

/// Startup splash mark: the OMP logo (rounded frame + film perforations + play
/// triangle) drawn with vector primitives from design tokens. The canonical
/// brand asset is packages/design/brand/logo-mark.svg (see tools/gen-brand.mjs);
/// this is its SwiftUI twin, matching OmpLogoMark.kt on Android.
struct OmpLogoMark: View {
    let side: CGFloat

    var body: some View {
        Canvas { ctx, size in
            let u = size.width / 36.0 // one unit of the source viewBox

            // Frame: rounded rect inset 5.04..30.96 with 2.52 stroke, brand color.
            let frame = Path(roundedRect: CGRect(x: 5.04 * u, y: 7.92 * u, width: 25.92 * u, height: 20.16 * u), cornerRadius: 3.6 * u)
            ctx.stroke(frame, with: .color(OmpTheme.brand), lineWidth: 2.52 * u)

            // Film perforations: 5 pills on the top row (y 10.44..12.24) and 5 on
            // the bottom row (y 23.76..25.56), x starts 8.28, step 4.32, w 2.16.
            for row in [CGFloat(10.44), CGFloat(23.76)] {
                for i in 0..<5 {
                    let x = (CGFloat(8.28) + CGFloat(i) * CGFloat(4.32)) * u
                    let pill = Path(roundedRect: CGRect(x: x, y: row * u, width: CGFloat(2.16) * u, height: CGFloat(1.8) * u), cornerRadius: CGFloat(0.36) * u)
                    ctx.fill(pill, with: .color(OmpTheme.brand))
                }
            }

            // Play triangle: (15.84,14.76) -> (21.24,18) -> (15.84,21.24), text color.
            var tri = Path()
            tri.move(to: CGPoint(x: 15.84 * u, y: 14.76 * u))
            tri.addLine(to: CGPoint(x: 21.24 * u, y: 18.0 * u))
            tri.addLine(to: CGPoint(x: 15.84 * u, y: 21.24 * u))
            tri.closeSubpath()
            ctx.fill(tri, with: .color(OmpTheme.text))
        }
        .frame(width: side, height: side)
    }
}
