import SwiftUI

struct OutfitsView: View {
    @Environment(Store.self) private var store
    @State private var selected: String?
    /// Days showing the try-on; kept here because the pager can rebuild a day's page when its plan reloads.
    @State private var onYou: Set<String> = []

    /// Planned days from today on, plus days still being styled.
    private var days: [String] {
        Set(store.plans.map(\.date).filter { $0 >= Day.today }).union(store.planningDates).sorted()
    }

    var body: some View {
        VStack(spacing: 0) {
            if days.isEmpty {
                EmptyPlan { store.sheet = .plan }
            } else {
                // One day has nowhere to jump to.
                if days.count > 1 { DayStrip(days: days, selected: $selected) }
                ScrollView(.horizontal) {
                    LazyHStack(spacing: 0) {
                        ForEach(days, id: \.self) { date in
                            DayPage(date: date, showsTryOn: Binding(get: { onYou.contains(date) }, set: { if $0 { onYou.insert(date) } else { onYou.remove(date) } }))
                                .containerRelativeFrame(.horizontal)
                                .scrollTransition(axis: .horizontal) { content, phase in
                                    content
                                        .scaleEffect(phase.isIdentity ? 1 : 0.9)
                                        .opacity(phase.isIdentity ? 1 : 0.3)
                                }
                        }
                    }
                    .scrollTargetLayout()
                }
                .scrollTargetBehavior(.paging)
                .scrollIndicators(.hidden)
                .scrollPosition(id: $selected)
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(Theme.canvas.ignoresSafeArea())
        .toolbar(.hidden, for: .navigationBar)
        .onChange(of: days) { _, days in
            if selected == nil || !days.contains(selected!) { selected = days.first }
        }
        .onAppear { selected = selected ?? days.first }
        .sensoryFeedback(.selection, trigger: selected)
    }
}

private struct EmptyPlan: View {
    let plan: () -> Void

    var body: some View {
        VStack(spacing: 18) {
            Spacer()
            Image(systemName: "hanger")
                .font(.system(size: 54, weight: .thin))
                .foregroundStyle(Theme.muted)
            Text("Nothing planned").font(.display(34))
            Text("Choose a style and get a fresh outfit\nfor each day.")
                .multilineTextAlignment(.center)
                .foregroundStyle(Theme.muted)
            Spacer()
            Button("Plan my week", action: plan).buttonStyle(QuietButtonStyle())
        }
        .padding(24)
    }
}

/// A quiet line of planned dates, the current one in ink with a dot under it; tap to jump.
private struct DayStrip: View {
    let days: [String]
    @Binding var selected: String?
    @Namespace private var marker

    var body: some View {
        ScrollView(.horizontal) {
            HStack(spacing: 20) {
                ForEach(days, id: \.self) { date in
                    let isSelected = date == selected
                    Button {
                        withAnimation(Theme.spring) { selected = date }
                    } label: {
                        VStack(spacing: 4) {
                            Group {
                                if date == Day.today { Text("Today") } else { Text(Day.date(date), format: .dateTime.weekday(.abbreviated).day()) }
                            }
                            .font(.subheadline.weight(isSelected ? .semibold : .regular).monospacedDigit())
                            .foregroundStyle(isSelected ? Theme.ink : Theme.muted)
                            Circle().fill(Theme.ink).frame(width: 4, height: 4)
                                .opacity(isSelected ? 1 : 0)
                                .matchedGeometryEffect(id: isSelected ? "marker" : date, in: marker)
                        }
                        .frame(minHeight: 36)
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel(Text(Day.date(date), format: .dateTime.weekday(.wide).day().month()))
                    .accessibilityAddTraits(isSelected ? .isSelected : [])
                }
            }
            .padding(.horizontal, 24)
        }
        .scrollIndicators(.hidden)
        .padding(.top, 4)
    }
}

private struct DayPage: View {
    @Environment(Store.self) private var store
    let date: String
    @Binding var showsTryOn: Bool

    private var plan: Plan? { store.plans.first { $0.date == date } }
    private var isStyling: Bool { store.planningDates.contains(date) }
    private var canTryOn: Bool { plan != nil && !isStyling && store.config?.hasModelReference == true }

    /// Parts the outfit being styled will have, and ones it may or may not get, from its weather and what the closet holds.
    private var expectedOutfit: (parts: Set<String>, maybe: Set<String>) {
        let day = store.planning[date]
        let owned = Set(store.items.filter(\.isAvailable).map(\.part))
        // A swap keeps the outfit's shape.
        if day?.replace != nil, let plan {
            return (Set(plan.garmentIds.compactMap { store.item($0)?.part }), [])
        }
        var parts: Set<String> = ["upperbody", "lowerbody", "shoes"]
        var maybe: Set<String> = []
        switch day?.weather ?? plan?.weather ?? "auto" {
        case "warm": break
        case "cold": parts.formUnion(["midlayer", "wholebody_up"])
        case "rain": parts.insert("wholebody_up"); maybe.insert("midlayer")
        default: maybe.insert("midlayer")
        }
        return (parts.intersection(owned).union(["upperbody", "lowerbody"]), maybe.intersection(owned))
    }

    /// "Casual · Rain", leaving out what wasn't chosen.
    private var subtitle: String {
        let weather = ["warm": "Warm", "mild": "Mild", "cold": "Cold", "rain": "Rain"][plan?.weather ?? store.planning[date]?.weather ?? ""]
        return [plan?.style ?? store.planning[date]?.style, weather].compactMap(\.self).joined(separator: " · ")
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            HStack(alignment: .center, spacing: 12) {
                VStack(alignment: .leading, spacing: 4) {
                    Text(subtitle.isEmpty ? " " : subtitle).eyebrow()
                    Text(Day.date(date), format: .dateTime.weekday(.wide)).font(.display(38))
                }
                Spacer(minLength: 0)
                if let plan, !isStyling { DayMenu(plan: plan).transition(.opacity) }
            }
            .padding(.horizontal, 24)
            .padding(.top, 8)

            // The outfit and the try-on share the big space, like the front and back of a piece.
            Group {
                if isStyling || plan == nil {
                    StylingPlaceholder(expected: expectedOutfit)
                } else if let plan, showsTryOn, canTryOn {
                    TryOnPanel(plan: plan).transition(.opacity)
                } else if let plan {
                    DressedOutfit(items: plan.garmentIds.compactMap(store.item), plan: plan)
                        .id(plan.garmentIds.joined())
                        .transition(.opacity)
                }
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            .padding(.vertical, 12)
            .padding(.horizontal, 32)
            .animation(.easeInOut(duration: 0.25), value: showsTryOn)

            if canTryOn, let plan {
                HStack(spacing: 6) {
                    ChoiceChip(title: "Outfit", selected: !showsTryOn) { showsTryOn = false }
                    ChoiceChip(title: "On you", symbol: plan.tryOn?.status == "processing" ? "sparkles" : nil, selected: showsTryOn) { showsTryOn = true }
                }
                .frame(maxWidth: .infinity)
                .padding(.bottom, 14)
                .sensoryFeedback(.selection, trigger: showsTryOn)
            }

            Group {
                if let plan, !isStyling {
                    DayDetails(plan: plan).transition(.opacity)
                } else {
                    VStack(alignment: .leading, spacing: 6) {
                        Text("Styling…").font(.display(24))
                        Text(store.progress["plan:\(date)"] ?? "Picking pieces that go together.")
                            .font(.subheadline).foregroundStyle(Theme.muted).lineLimit(2)
                            .contentTransition(.opacity)
                    }
                    .animation(.easeInOut(duration: 0.25), value: store.progress["plan:\(date)"])
                    .frame(maxWidth: .infinity, alignment: .leading)
                }
            }
            .padding(.horizontal, 24)
        }
        .padding(.bottom, 16)
        .animation(Theme.spring, value: isStyling)
        // A restyle is a different outfit; show it first.
        .onChange(of: plan?.garmentIds) { old, new in if old != nil, new != nil { showsTryOn = false } }
    }
}

/// Restyle and remove, tucked into one round button by the day's title.
private struct DayMenu: View {
    @Environment(Store.self) private var store
    let plan: Plan

    var body: some View {
        Menu {
            Button("Restyle", systemImage: "sparkles") { Task { await store.generate([PlanDay(plan)]) } }
            Button("Remove", systemImage: "trash", role: .destructive) { Task { await store.deletePlan(plan) } }
        } label: {
            Image(systemName: "ellipsis")
                .font(.body.weight(.semibold))
                .frame(width: 44, height: 44)
                .foregroundStyle(Theme.ink)
                .background(Theme.ink.opacity(0.06), in: Circle())
        }
        .accessibilityLabel("Outfit options")
    }
}

/// The outfit's name, why it works (in full), what's in the wash, and the try-on.
private struct DayDetails: View {
    @Environment(Store.self) private var store
    let plan: Plan

    private var inLaundry: [Item] { plan.garmentIds.compactMap(store.item).filter { !$0.isAvailable } }

    @State private var expanded = false

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            // The reason starts folded so the outfit gets the room; tap the name to read why it works.
            Button {
                withAnimation(Theme.spring) { expanded.toggle() }
            } label: {
                VStack(alignment: .leading, spacing: 6) {
                    HStack(alignment: .firstTextBaseline, spacing: 8) {
                        Text(plan.name).font(.display(26)).lineLimit(2).minimumScaleFactor(0.85).multilineTextAlignment(.leading)
                        Spacer(minLength: 0)
                        Image(systemName: "chevron.down").font(.footnote.weight(.semibold)).foregroundStyle(Theme.muted)
                            .rotationEffect(.degrees(expanded ? 180 : 0))
                    }
                    if expanded {
                        Text(plan.reason).font(.subheadline).foregroundStyle(Theme.muted)
                            .multilineTextAlignment(.leading)
                            .fixedSize(horizontal: false, vertical: true)
                            .transition(.opacity.combined(with: .move(edge: .top)))
                    }
                }
                .foregroundStyle(Theme.ink)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityHint(expanded ? "Hides why it works" : "Shows why it works")
            if !inLaundry.isEmpty {
                HStack(spacing: 10) {
                    Label("\(inLaundry.map(\.name).formatted()) in the wash", systemImage: "washer")
                        .font(.footnote.weight(.medium)).foregroundStyle(Theme.ink)
                    Spacer(minLength: 0)
                    // Something is in the wash, so restyling becomes the obvious next step.
                    Button("Restyle", systemImage: "sparkles") { Task { await store.generate([PlanDay(plan)]) } }
                        .buttonStyle(QuietButtonStyle())
                }
            }
        }
    }
}

/// Where each top sits when one, two or three are layered: outermost at the back right, base top in front.
let topFan: [[(x: CGFloat, width: CGFloat)]] = [[(0.5, 0.82)], [(0.62, 0.7), (0.4, 0.66)], [(0.68, 0.6), (0.5, 0.6), (0.32, 0.58)]]

/// The outfit laid out as it is worn: layers and top above bottoms, shoes at the feet.
struct DressedOutfit: View {
    let items: [Item]
    var plan: Plan?

    private func first(_ part: String) -> Item? { items.first { $0.part == part } }

    var body: some View {
        let tops = ["wholebody_up", "midlayer", "upperbody"].compactMap(first)
        let bottom = first("lowerbody")
        let shoes = first("shoes")
        let accessory = first("accessories_up")
        GeometryReader { geometry in
            let width = geometry.size.width
            let height = geometry.size.height
            // Cutouts carry ~6% padding, so zones overlap slightly to read as one figure.
            ZStack {
                ForEach(Array(tops.enumerated()), id: \.element.id) { index, top in
                    let slot = topFan[tops.count - 1][index]
                    GarmentPiece(item: top, order: index, plan: plan)
                        .frame(width: width * slot.width, height: height * 0.4)
                        .position(x: width * slot.x, y: height * (0.2 + 0.005 * CGFloat(index)))
                        .zIndex(Double(index) + 1)
                }
                if let bottom {
                    GarmentPiece(item: bottom, order: tops.count, plan: plan)
                        .frame(width: width * 0.8, height: height * 0.46)
                        .position(x: width * 0.5, y: height * 0.6)
                        .zIndex(0.5)
                }
                if let shoes {
                    GarmentPiece(item: shoes, order: tops.count + 1, plan: plan)
                        .frame(width: width * 0.48, height: height * 0.16)
                        .position(x: width * 0.5, y: height * 0.91)
                }
                if let accessory {
                    GarmentPiece(item: accessory, order: tops.count + 2, plan: plan)
                        .frame(width: width * 0.26, height: height * 0.14)
                        .position(x: width * 0.88, y: height * 0.08)
                        .zIndex(5)
                }
            }
        }
        .accessibilityElement(children: .contain)
    }
}

private struct GarmentPiece: View {
    @Environment(Store.self) private var store
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    let item: Item
    let order: Int
    let plan: Plan?
    @State private var shown = false
    @State private var editing = false

    var body: some View {
        GarmentImage(item: item)
            .contentShape(.contextMenuPreview, RoundedRectangle(cornerRadius: 24, style: .continuous))
            .contextMenu {
                if let plan {
                    Button("Swap this piece", systemImage: "arrow.triangle.2.circlepath") {
                        Task { await store.generate([PlanDay(plan, replace: item.id)]) }
                    }
                }
                Button(item.isAvailable ? "In the wash" : "Back from the wash", systemImage: "washer") {
                    Task { await store.setUnavailable([item.id], item.isAvailable) }
                }
                Button("Remove piece", systemImage: "trash", role: .destructive) { Task { await store.delete(item) } }
            }
            // After the menu, so the long-press preview shows the piece without its glow cut off at the edges.
            .garmentLift()
            .saturation(item.isAvailable ? 1 : 0)
            .opacity(shown ? (item.isAvailable ? 1 : 0.45) : 0)
            .offset(y: shown || reduceMotion ? 0 : 28)
            .scaleEffect(shown || reduceMotion ? 1 : 0.94)
            .onTapGesture { editing = true }
            .sheet(isPresented: $editing) { ItemSheet(item: item) }
            .onAppear {
                withAnimation(Theme.spring.delay(Double(order) * 0.08)) { shown = true }
            }
            .animation(Theme.spring, value: item.isAvailable)
    }
}

/// A garment skeleton laid out like DressedOutfit; a layer the stylist may or may not add fades in and out.
private struct StylingPlaceholder: View {
    let expected: (parts: Set<String>, maybe: Set<String>)
    @State private var showsMaybe = false

    var body: some View {
        let parts = expected.parts.union(showsMaybe ? expected.maybe : [])
        let tops = ["wholebody_up", "midlayer", "upperbody"].filter(parts.contains)
        GeometryReader { geometry in
            let width = geometry.size.width
            let height = geometry.size.height
            ZStack {
                ForEach(Array(tops.enumerated()), id: \.element) { index, part in
                    let slot = topFan[tops.count - 1][index]
                    GarmentSkeleton(kind: GarmentKind(part: part, name: "hood"))
                        .frame(width: width * slot.width * 0.86, height: height * 0.34)
                        .position(x: width * slot.x, y: height * 0.2)
                        .zIndex(Double(index) + 1)
                        .transition(.scale(scale: 0.85).combined(with: .opacity))
                }
                GarmentSkeleton(kind: .pants)
                    .frame(width: width * 0.8, height: height * 0.4)
                    .position(x: width * 0.5, y: height * 0.6)
                if parts.contains("shoes") {
                    GarmentSkeleton(kind: .shoes)
                        .frame(width: width * 0.36, height: height * 0.12)
                        .position(x: width * 0.5, y: height * 0.91)
                }
            }
        }
        .task(id: expected.maybe) {
            guard !expected.maybe.isEmpty else { return showsMaybe = false }
            while !Task.isCancelled {
                try? await Task.sleep(for: .seconds(2))
                withAnimation(Theme.spring) { showsMaybe.toggle() }
            }
        }
        .accessibilityElement()
        .accessibilityLabel("Styling outfit")
    }
}

/// The "On you" side of a day: the try-on photo (tap to open it full screen), its progress, or the button to make one.
private struct TryOnPanel: View {
    @Environment(Store.self) private var store
    @Namespace private var zoom
    @State private var showing = false
    let plan: Plan

    var body: some View {
        Group {
            switch plan.tryOn?.status {
            case "ready":
                Button { showing = true } label: {
                    RetryingAsyncImage(url: store.url(plan.tryOn?.image, width: 1200), transaction: Transaction(animation: .easeOut(duration: 0.35))) { phase in
                        if case .success(let image) = phase { image.resizable().scaledToFit().transition(.opacity) } else { Color.clear }
                    }
                    .clipShape(RoundedRectangle(cornerRadius: 24, style: .continuous))
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
                }
                .buttonStyle(PressableStyle())
                .matchedTransitionSource(id: plan.date, in: zoom)
                .accessibilityLabel("You wearing \(plan.name)")
                .accessibilityHint("Opens it full screen")
            case "processing":
                VStack(spacing: 18) {
                    BodySkeleton().frame(maxHeight: .infinity)
                    TryOnSteps(status: store.progress["tryon:\(plan.date)"])
                }
            default:
                VStack(spacing: 14) {
                    Image(systemName: "person.crop.rectangle").font(.system(size: 40, weight: .thin)).foregroundStyle(Theme.muted)
                    Text(plan.tryOn?.status == "failed" ? "That try-on didn't work" : "See this outfit on you").font(.display(24))
                    if plan.tryOn?.status == "failed", let error = plan.tryOn?.error {
                        Text(error).font(.footnote).foregroundStyle(Theme.muted).multilineTextAlignment(.center).lineLimit(3)
                    }
                    Button(plan.tryOn?.status == "failed" ? "Try again" : "Try it on") { Task { await store.tryOn(plan) } }
                        .buttonStyle(QuietButtonStyle())
                        .accessibilityHint("Makes a photo of you wearing this outfit")
                }
                .foregroundStyle(Theme.ink)
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .animation(Theme.spring, value: plan.tryOn?.status)
        .sensoryFeedback(.success, trigger: plan.tryOn?.status == "ready")
        .fullScreenCover(isPresented: $showing) {
            TryOnViewer(plan: plan).navigationTransition(.zoom(sourceID: plan.date, in: zoom))
        }
    }
}

/// Where a try-on is: in line, being made (again, after a rejected try), or being checked against the outfit.
private struct TryOnSteps: View {
    let status: String?
    private static let steps = ["In line", "Dressing you", "Checking"]

    /// The server reports "Waiting in line…" or "Up next…", then nothing while it makes the photo, "Checking the photo…",
    /// and "Retrying (2/3): reason" when the check sends it back.
    private var current: Int {
        guard let status else { return 1 }
        if status.hasPrefix("Waiting") || status.hasPrefix("Up next") { return 0 }
        return status.hasPrefix("Checking") ? 2 : 1
    }

    private var detail: String {
        guard let status else { return "About a minute" }
        if current == 2 { return "Making sure every piece and print matches" }
        return status.replacingOccurrences(of: #"^Retrying \((\d)/(\d)\): "#, with: "Try $1 of $2: ", options: .regularExpression)
    }

    var body: some View {
        VStack(spacing: 10) {
            HStack(spacing: 6) {
                ForEach(Array(Self.steps.enumerated()), id: \.offset) { index, step in
                    HStack(spacing: 6) {
                        Image(systemName: index < current ? "checkmark.circle.fill" : index == current ? "circle.dotted" : "circle")
                            .symbolEffect(.rotate, isActive: index == current)
                        Text(step)
                    }
                    .font(.footnote.weight(index == current ? .semibold : .regular))
                    .foregroundStyle(index <= current ? Theme.ink : Theme.muted)
                    if index < Self.steps.count - 1 {
                        Capsule().fill(index < current ? Theme.ink : Theme.muted.opacity(0.3)).frame(width: 14, height: 1.5)
                    }
                }
            }
            Text(detail).font(.footnote).foregroundStyle(Theme.muted).multilineTextAlignment(.center).lineLimit(2).contentTransition(.opacity)
        }
        .animation(.easeInOut(duration: 0.25), value: status)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel("Trying it on: \(Self.steps[current])")
        .accessibilityValue(detail)
    }
}

private struct TryOnViewer: View {
    @Environment(Store.self) private var store
    @Environment(\.dismiss) private var dismiss
    let plan: Plan
    /// Tapping the photo hides the close button and details to see all of it.
    @State private var chrome = true

    var body: some View {
        ZStack(alignment: .bottom) {
            Color.black
                .overlay {
                    RetryingAsyncImage(url: store.url(plan.tryOn?.image, width: 1600)) { phase in
                        if case .success(let image) = phase { image.resizable().scaledToFill() } else { Color.clear }
                    }
                }
                .clipped()
                .ignoresSafeArea()
                .contentShape(Rectangle())
                .onTapGesture { withAnimation(.easeInOut(duration: 0.2)) { chrome.toggle() } }
                .accessibilityLabel("You wearing \(plan.name)")
                .accessibilityAddTraits(.isImage)

            if chrome {
                HStack(spacing: 12) {
                    VStack(alignment: .leading, spacing: 2) {
                        Text(plan.style).font(.caption.weight(.semibold)).tracking(1.6).textCase(.uppercase).foregroundStyle(Theme.ink.opacity(0.75))
                        Text(plan.name).font(.display(24)).foregroundStyle(Theme.ink).lineLimit(2)
                        if let warnings = plan.tryOn?.warnings, !warnings.isEmpty {
                            ReviewerNote(warnings: warnings, color: Theme.ink.opacity(0.75)).padding(.top, 4)
                        }
                    }
                    Spacer(minLength: 0)
                    Button("Try again", systemImage: "arrow.clockwise") {
                        Task { await store.tryOn(plan) }
                        dismiss()
                    }
                    .labelStyle(.iconOnly)
                    .buttonStyle(QuietButtonStyle())
                }
                .padding(.leading, 20)
                .padding([.trailing, .vertical], 14)
                .glass(in: RoundedRectangle(cornerRadius: 28, style: .continuous))
                .padding(.horizontal, 12)
                .padding(.bottom, 4)
                .transition(.move(edge: .bottom).combined(with: .opacity))
            }
        }
        .overlay(alignment: .topTrailing) {
            if chrome {
                // The frame goes inside the label so the whole circle is tappable, not just the glyph.
                Button { dismiss() } label: {
                    Image(systemName: "xmark")
                        .font(.body.weight(.semibold))
                        .foregroundStyle(Theme.ink)
                        .frame(width: 44, height: 44)
                        .glass(in: Circle())
                        .contentShape(Circle())
                }
                .accessibilityLabel("Close")
                    .padding(.horizontal, 16)
                    .transition(.opacity)
            }
        }
        .statusBarHidden(!chrome)
        // Light text on dark glass reads over any photo.
        .environment(\.colorScheme, .dark)
    }
}
