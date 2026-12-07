// Renders the Agent Finder icon to a 1024px PNG: a two-tone Finder-style face with
// Claude-style sparkles for eyes and a wide smile, all in one navy line weight.
import AppKit

let size: CGFloat = 1024
let img = NSImage(size: NSSize(width: size, height: size))
img.lockFocus()

func rgb(_ r: CGFloat, _ g: CGFloat, _ b: CGFloat) -> NSColor { NSColor(calibratedRed: r, green: g, blue: b, alpha: 1) }

// Rounded-square background, macOS style; everything is clipped to it.
let bg = NSBezierPath(roundedRect: NSRect(x: 100, y: 100, width: 824, height: 824), xRadius: 185, yRadius: 185)
NSGraphicsContext.saveGraphicsState()
bg.addClip()

// Left half of the face: deep blue.
NSGradient(starting: rgb(0.16, 0.56, 0.98), ending: rgb(0.04, 0.33, 0.85))!.draw(in: bg, angle: -90)

// Right half: light, split from the left by a profile line with a nose.
let right = NSBezierPath()
right.move(to: NSPoint(x: 548, y: 940))
right.curve(to: NSPoint(x: 468, y: 560), controlPoint1: NSPoint(x: 540, y: 760), controlPoint2: NSPoint(x: 470, y: 640))
right.curve(to: NSPoint(x: 545, y: 490), controlPoint1: NSPoint(x: 466, y: 515), controlPoint2: NSPoint(x: 510, y: 495))
right.curve(to: NSPoint(x: 590, y: 80), controlPoint1: NSPoint(x: 560, y: 360), controlPoint2: NSPoint(x: 580, y: 200))
right.line(to: NSPoint(x: 940, y: 80))
right.line(to: NSPoint(x: 940, y: 940))
right.close()
NSGradient(starting: rgb(0.96, 0.98, 1.0), ending: rgb(0.80, 0.89, 0.99))!.draw(in: right, angle: -90)

// A Claude-style sparkle: tapered rays of alternating length around a small core.
func sparkle(at c: NSPoint, scale k: CGFloat, rays: Int) -> NSBezierPath {
    let p = NSBezierPath()
    for i in 0..<rays {
        let a = CGFloat(i) / CGFloat(rays) * 2 * .pi + .pi / 2
        let len: CGFloat = i % 2 == 0 ? 165 : 125
        let wb: CGFloat = 44, wt: CGFloat = i % 2 == 0 ? 28 : 24
        let ray = NSBezierPath()
        ray.move(to: NSPoint(x: 0, y: -wb / 2))
        ray.line(to: NSPoint(x: len - wt / 2, y: -wt / 2))
        ray.appendArc(withCenter: NSPoint(x: len - wt / 2, y: 0), radius: wt / 2, startAngle: -90, endAngle: 90)
        ray.line(to: NSPoint(x: 0, y: wb / 2))
        ray.close()
        var t = AffineTransform.identity
        t.translate(x: c.x, y: c.y)
        t.scale(k)
        t.rotate(byRadians: a)
        ray.transform(using: t)
        p.append(ray)
    }
    p.appendOval(in: NSRect(x: c.x - 36 * k, y: c.y - 36 * k, width: 72 * k, height: 72 * k))
    p.windingRule = .nonZero
    return p
}

// Eyes: filled orange sparkles with a navy outline as thick as the smile. The outline is
// stroked at double width first and the fill drawn over it, so only the outer half shows.
let lineColor = rgb(0.05, 0.11, 0.28)
let lineWidth: CGFloat = 30
for c in [NSPoint(x: 340, y: 670), NSPoint(x: 712, y: 670)] {
    let eye = sparkle(at: c, scale: 0.62, rays: 12)
    eye.lineWidth = lineWidth * 2
    eye.lineJoinStyle = .round
    lineColor.setStroke()
    eye.stroke()
    rgb(0.85, 0.47, 0.34).setFill()
    eye.fill()
}

// Mouth: the classic wide smile, crossing the profile line.
let smile = NSBezierPath()
smile.move(to: NSPoint(x: 268, y: 370))
smile.curve(to: NSPoint(x: 770, y: 380), controlPoint1: NSPoint(x: 390, y: 220), controlPoint2: NSPoint(x: 650, y: 225))
smile.lineWidth = lineWidth
smile.lineCapStyle = .round
lineColor.setStroke()
smile.stroke()

NSGraphicsContext.restoreGraphicsState()
img.unlockFocus()

let rep = NSBitmapImageRep(data: img.tiffRepresentation!)!
try! rep.representation(using: .png, properties: [:])!.write(to: URL(fileURLWithPath: CommandLine.arguments[1]))
