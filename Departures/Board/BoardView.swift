import SwiftUI
import UIKit

/// The departure screen, rebuilt for a portrait phone: same title bar, same
/// colours and symbols, bilingual throughout. The stops go on one line under the
/// destination (so nothing scrolls sideways, and a few trains fit at half
/// height); a train's own view has them all.
struct BoardView: View {
    let rows: [BoardRow]
    let station: Station
    let now: Date
    var message: String? = nil
    var isLoading: Bool = false
    /// Timetable rows: no platforms or delays to show.
    var isScheduled: Bool = false
    /// Called when a train is tapped.
    var onSelectRow: ((BoardRow) -> Void)? = nil
    /// Trains that already left, shown above the upcoming ones; nil while hidden.
    var earlierRows: [BoardRow]? = nil
    /// Shows or hides the earlier trains; no button without it.
    var onToggleEarlier: (() -> Void)? = nil
    /// Rows from the timetable past the live ones: no platform or countdown yet.
    var timetableRowIDs: Set<String> = []
    /// A later day the board shows (the timetable's whole day) instead of today.
    var chosenDay: Date? = nil

    var body: some View {
        let _ = PerfProbe.body("BoardView")
        // Lazy: a whole day's trains at a busy station run to hundreds of rows.
        LazyVStack(spacing: 0) {
            BoardTitleBar(now: now, chosenDay: chosenDay)
            BoardColumnHeader()

            if let onToggleEarlier {
                EarlierToggle(isShowing: earlierRows != nil, action: onToggleEarlier)
                DottedRule()
            }
            if let earlierRows {
                Group {
                    if earlierRows.isEmpty {
                        BoardMessage(text: "No earlier trains | Aucun train précédent")
                        DottedRule()
                    }
                    ForEach(earlierRows) { row in
                        rowButton(BoardRowView(row: row, isUnion: station.isUnion, accessible: station.accessible,
                                               now: now, showsPlatform: false, isDeparted: true), row: row)
                        DottedRule()
                    }
                }
                .transition(.opacity.combined(with: .move(edge: .bottom)))
            }

            if rows.isEmpty {
                BoardMessage(text: message ?? "No upcoming trains | Aucun train à venir", isLoading: isLoading)
                DottedRule()
            } else {
                ForEach(Array(rows.enumerated()), id: \.element.id) { index, row in
                    // A heading where the trains go on to another day: tomorrow, or a weekday.
                    if let day = BoardDay.heading(for: row.scheduled,
                                                  after: index == 0 ? chosenDay ?? now : rows[index - 1].scheduled,
                                                  now: now) {
                        BoardDayHeading(english: day.english, french: day.french)
                        DottedRule()
                    }
                    rowButton(BoardRowView(row: row, isUnion: station.isUnion, accessible: station.accessible,
                                           now: now, showsPlatform: !isScheduled && !timetableRowIDs.contains(row.id)),
                              row: row)
                    DottedRule()
                }
            }

            if rows.contains(where: \.isExpress) {
                ExpressLegend()
            }
        }
        .padding(.bottom, 6)
        .background(BoardTheme.background)
        .clipShape(RoundedRectangle(cornerRadius: 20, style: .continuous))
        .environment(\.colorScheme, .dark)
        .accessibilityElement(children: .contain)
    }

    @ViewBuilder
    private func rowButton(_ rowView: BoardRowView, row: BoardRow) -> some View {
        if let onSelectRow {
            Button {
                onSelectRow(row)
            } label: {
                rowView.contentShape(Rectangle())
            }
            .buttonStyle(BoardRowButtonStyle())
            .accessibilityHint("Shows every stop of this train")
        } else {
            rowView
        }
    }
}

/// Which day a train on the board leaves, when it isn't today.
enum BoardDay {
    /// "Tomorrow | Demain", or the weekday and date further ahead, when `date` falls
    /// on a later day than `previous` (the train above, or now) and isn't today.
    static func heading(for date: Date, after previous: Date, now: Date) -> (english: String, french: String)? {
        let day = TorontoTime.dateWire(date)
        guard day != TorontoTime.dateWire(previous), day != TorontoTime.dateWire(now) else { return nil }
        return names(for: date, now: now)
    }

    /// "Today", "Tomorrow", or the weekday and date, in English and French.
    static func names(for date: Date, now: Date) -> (english: String, french: String) {
        let day = TorontoTime.dateWire(date)
        if day == TorontoTime.dateWire(now) { return ("Today", "Aujourd'hui") }
        if let tomorrow = calendar.date(byAdding: .day, value: 1, to: now), day == TorontoTime.dateWire(tomorrow) {
            return ("Tomorrow", "Demain")
        }
        let french = Self.french.string(from: date)
        return (Self.english.string(from: date), french.prefix(1).uppercased() + french.dropFirst())
    }

    static var calendar: Calendar {
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = TorontoTime.zone
        return calendar
    }

    private static func formatter(_ format: String, _ locale: String) -> DateFormatter {
        let formatter = DateFormatter()
        formatter.locale = Locale(identifier: locale)
        formatter.timeZone = TorontoTime.zone
        formatter.dateFormat = format
        return formatter
    }

    private static let english = formatter("EEEE, MMM d", "en_CA")
    private static let french = formatter("EEEE d MMM", "fr_CA")
}

/// Above the first train of another day, across the board.
private struct BoardDayHeading: View {
    let english: String
    let french: String

    var body: some View {
        HStack(spacing: 8) {
            Image(systemName: "calendar")
                .font(.system(size: 12, weight: .bold))
            Text("\(english) | \(french)")
                .font(.system(size: 13.5, weight: .bold))
                .lineLimit(1)
                .minimumScaleFactor(0.8)
        }
        .foregroundStyle(BoardTheme.time)
        .frame(maxWidth: .infinity)
        .padding(.vertical, 7)
        .background(BoardTheme.headerStrip)
        .accessibilityElement(children: .combine)
        .accessibilityLabel(english)
    }
}

/// The small button above the trains that shows or hides the ones that already left.
private struct EarlierToggle: View {
    let isShowing: Bool
    let action: () -> Void

    var body: some View {
        Button(action: action) {
            HStack(spacing: 6) {
                Image(systemName: isShowing ? "chevron.down" : "chevron.up")
                    .font(.system(size: 11, weight: .heavy))
                Text(isShowing ? "Hide earlier trains | Masquer" : "Earlier trains | Trains précédents")
                    .font(.system(size: 12.5, weight: .bold))
                    .lineLimit(1)
                    .minimumScaleFactor(0.8)
            }
            .foregroundStyle(BoardTheme.frenchGrey)
            .frame(maxWidth: .infinity)
            .padding(.vertical, 7)
            .contentShape(Rectangle())
        }
        .buttonStyle(BoardRowButtonStyle())
        .accessibilityLabel(isShowing ? "Hide earlier trains" : "Show earlier trains")
    }
}

// MARK: - Title bar

struct BoardTitleBar: View {
    let now: Date
    /// A later day than today: the title says which.
    var chosenDay: Date? = nil

    var body: some View {
        HStack(alignment: .center, spacing: 10) {
            TrainFrontIcon()
                .fill(BoardTheme.white, style: FillStyle(eoFill: true))
                .frame(width: 22, height: 28)

            VStack(alignment: .leading, spacing: 0) {
                let day = chosenDay.map { BoardDay.names(for: $0, now: now) }
                Text(day?.english ?? "Train Departures")
                    .font(.system(size: 17, weight: .bold))
                    .foregroundStyle(chosenDay == nil ? BoardTheme.white : BoardTheme.time)
                Text(day?.french ?? "Départs des trains")
                    .font(.system(size: 15, weight: .semibold))
                    .foregroundStyle(BoardTheme.frenchGrey)
            }
            .lineLimit(1)
            .minimumScaleFactor(0.8)

            Spacer(minLength: 8)

            Text(TorontoTime.clock(now))
                .font(.system(size: 29, weight: .bold).monospacedDigit())
                .foregroundStyle(BoardTheme.white)
                .lineLimit(1)
                .minimumScaleFactor(0.7)
                .contentTransition(.identity)
        }
        .padding(.horizontal, BoardTheme.horizontalPadding)
        .padding(.top, 12)
        .padding(.bottom, 9)
    }
}

// MARK: - Column headings

/// The column headings under the title, as on GO's departures page: Scheduled over
/// the times, Line over the lines' names, Platform on the right, on a grey strip
/// between dotted rules.
struct BoardColumnHeader: View {
    var body: some View {
        VStack(spacing: 0) {
            DottedRule()
            HStack(spacing: 0) {
                Text("Scheduled")
                    .frame(width: BoardTheme.lineIndent, alignment: .leading)
                Text("Line")
                Spacer(minLength: 6)
                Text("Platform")
            }
            .font(.system(size: 12.5, weight: .bold))
            .foregroundStyle(BoardTheme.white)
            .lineLimit(1)
            .padding(.horizontal, BoardTheme.horizontalPadding)
            .padding(.vertical, 5)
            DottedRule()
        }
        .background(BoardTheme.headerStrip)
        .accessibilityElement(children: .combine)
        .accessibilityAddTraits(.isHeader)
    }
}

// MARK: - Day strip

/// Today and the week after it, weekday over date like a calendar's week: one tap
/// picks the day (the trip card's; a board's is in its bottom bar's day menu).
struct DayStrip: View {
    /// A later day at midnight; nil for today.
    let selected: Date?
    let now: Date
    let onSelect: (Date?) -> Void

    var body: some View {
        HStack(spacing: 5) {
            ForEach(Array(days.enumerated()), id: \.element) { index, day in
                let isOn = index == 0 ? selected == nil : day == selected
                Button {
                    onSelect(index == 0 ? nil : day)
                } label: {
                    VStack(spacing: 1) {
                        Text(index == 0 ? "Today" : Self.weekday.string(from: day))
                            .font(.caption2.weight(.semibold))
                            .lineLimit(1)
                            .minimumScaleFactor(0.7)
                        Text(Self.date.string(from: day))
                            .font(.callout.weight(.bold).monospacedDigit())
                    }
                    .foregroundStyle(isOn ? Color.white : Color.primary)
                    .frame(maxWidth: .infinity)
                    .padding(.vertical, 6)
                    .background(isOn ? Color.accentColor : Color(uiColor: .tertiarySystemFill),
                                in: RoundedRectangle(cornerRadius: 10, style: .continuous))
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityLabel(index == 0 ? "Today" : Self.spoken.string(from: day))
                .accessibilityAddTraits(isOn ? .isSelected : [])
            }
        }
        .accessibilityElement(children: .contain)
        .accessibilityLabel("Day")
    }

    /// Today and the next `BoardTime.daysAhead` days, at midnight.
    private var days: [Date] {
        let calendar = BoardDay.calendar
        let today = calendar.startOfDay(for: now)
        return (0...BoardTime.daysAhead).compactMap { calendar.date(byAdding: .day, value: $0, to: today) }
    }

    private static func formatter(_ format: String) -> DateFormatter {
        let formatter = DateFormatter()
        formatter.locale = Locale(identifier: "en_CA")
        formatter.timeZone = TorontoTime.zone
        formatter.dateFormat = format
        return formatter
    }

    private static let weekday = formatter("EEE")
    private static let date = formatter("d")
    private static let spoken = formatter("EEEE, MMMM d")
}

// MARK: - Row

struct BoardRowView: View {
    let row: BoardRow
    let isUnion: Bool
    let accessible: Bool
    let now: Date
    var showsPlatform: Bool = true
    /// Already left: dimmed, marked as departed.
    var isDeparted: Bool = false

    var body: some View {
        VStack(alignment: .leading, spacing: 3) {
            HStack(alignment: .center, spacing: 0) {
                Text(TorontoTime.hourMinute(row.scheduled))
                    .font(.system(size: 20, weight: .semibold).monospacedDigit())
                    .foregroundStyle(row.isCancelled ? BoardTheme.cancelled : BoardTheme.time)
                    .lineLimit(1)
                    .minimumScaleFactor(0.7)
                    .frame(width: BoardTheme.timeWidth, alignment: .leading)

                ZStack {
                    if row.isExpress {
                        ExpressBolt()
                            .fill(BoardTheme.white)
                            .frame(width: 9, height: 19)
                    }
                }
                .frame(width: BoardTheme.boltWidth)

                LineBadge(code: row.lineCode)
                    .padding(.trailing, BoardTheme.badgeGap)

                Text(row.destination)
                    .font(.system(size: 19, weight: .bold))
                    .foregroundStyle(BoardTheme.white)
                    .lineLimit(1)
                    .minimumScaleFactor(0.7)

                Spacer(minLength: 6)

                if !row.isCancelled, showsPlatform {
                    PlatformCell(row: row, isUnion: isUnion, accessible: accessible, now: now)
                }
            }

            detail
                .padding(.leading, BoardTheme.detailIndent)
        }
        .padding(.horizontal, BoardTheme.horizontalPadding)
        .padding(.vertical, 8)
        .opacity(isDeparted ? 0.55 : 1)
        .accessibilityElement(children: .combine)
    }

    @ViewBuilder
    private var detail: some View {
        if isDeparted {
            VStack(alignment: .leading, spacing: 2) {
                Text("Departed | Parti")
                    .font(.system(size: 14, weight: .bold))
                    .foregroundStyle(BoardTheme.frenchGrey)
                stopsText
            }
        } else if row.isCancelled {
            VStack(alignment: .leading, spacing: 2) {
                HStack(spacing: 5) {
                    Image(systemName: "xmark.circle.fill")
                        .font(.system(size: 14, weight: .bold))
                    Text("Cancelled | Annulé")
                        .font(.system(size: 15, weight: .bold))
                }
                .foregroundStyle(BoardTheme.cancelled)
                if let english = row.reasonEnglish {
                    Text(english)
                        .font(.system(size: 13.5, weight: .semibold))
                        .foregroundStyle(BoardTheme.white)
                }
                if let french = row.reasonFrench {
                    Text(french)
                        .font(.system(size: 13.5, weight: .semibold))
                        .foregroundStyle(BoardTheme.white)
                }
            }
        } else if row.isDelayed {
            VStack(alignment: .leading, spacing: 2) {
                Text("Delayed | Retardé  ·  \(TorontoTime.hourMinute(row.expected))")
                    .font(.system(size: 14, weight: .bold))
                    .foregroundStyle(BoardTheme.delayed)
                stopsText
            }
        } else {
            stopsText
        }
    }

    @ViewBuilder
    private var stopsText: some View {
        if !row.stops.isEmpty {
            // Quieter than the train above it (see `BoardTheme.stops`).
            Text(row.stops.joined(separator: " · "))
                .font(.system(size: 13))
                .foregroundStyle(BoardTheme.stops)
                .lineLimit(1)
                .truncationMode(.tail)
                .accessibilityLabel(row.stops.joined(separator: ", "))
        }
    }
}

/// Highlights a board row while it's pressed.
struct BoardRowButtonStyle: ButtonStyle {
    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .background(configuration.isPressed ? Color.white.opacity(0.1) : Color.clear)
    }
}

struct PlatformCell: View {
    let row: BoardRow
    let isUnion: Bool
    let accessible: Bool
    let now: Date

    var body: some View {
        if let platform = row.platform {
            HStack(spacing: 5) {
                Text(platform)
                    .font(.system(size: 20, weight: .semibold).monospacedDigit())
                    .foregroundStyle(BoardTheme.platform)
                    .lineLimit(1)
                    .minimumScaleFactor(0.7)
                if accessible {
                    AccessibleBadge()
                }
            }
        } else if isUnion, let predicted = row.predictedPlatform {
            // Not posted yet, but the train has used this one every time lately:
            // shown fainter, and marked as likely, until GO posts the real one.
            VStack(alignment: .trailing, spacing: 0) {
                Text(predicted)
                    .font(.system(size: 18, weight: .semibold).monospacedDigit())
                    .foregroundStyle(BoardTheme.platform.opacity(0.6))
                    .lineLimit(1)
                    .minimumScaleFactor(0.7)
                Text("likely")
                    .font(.system(size: 9.5, weight: .bold))
                    .foregroundStyle(BoardTheme.white.opacity(0.6))
                    .textCase(.uppercase)
            }
            .fixedSize()
            .accessibilityElement(children: .ignore)
            .accessibilityLabel("Platform likely \(predicted), not posted yet")
        } else if isUnion {
            // Union posts platforms about 10 minutes before departure. Until then, how
            // long till it does, short, as GO's own departures page has it: "29m", and
            // "-" for a train over an hour away.
            let minutes = Int(ceil(row.expected.addingTimeInterval(-600).timeIntervalSince(now) / 60))
            Group {
                if minutes > 60 {
                    Text(verbatim: "-")
                        .accessibilityLabel("Platform later")
                } else if minutes > 0 {
                    Text(verbatim: "\(minutes)m")
                        .accessibilityLabel("Platform in \(minutes) minutes")
                } else {
                    Text("Wait")
                        .accessibilityLabel("Platform any minute")
                }
            }
            .font(.system(size: 15, weight: .bold).monospacedDigit())
            .foregroundStyle(BoardTheme.white)
            .lineLimit(1)
            .fixedSize()
        }
    }
}

struct LineBadge: View {
    let code: String

    var body: some View {
        Text(code)
            .font(.system(size: 11.5, weight: .heavy))
            .foregroundStyle(.white)
            .frame(width: BoardTheme.badgeSize.width, height: BoardTheme.badgeSize.height)
            .background(BoardTheme.badge(code), in: RoundedRectangle(cornerRadius: 3, style: .continuous))
            .accessibilityLabel("Line \(code)")
    }
}

struct AccessibleBadge: View {
    var body: some View {
        Image(systemName: "figure.roll")
            .font(.system(size: 12, weight: .bold))
            .foregroundStyle(.white)
            .frame(width: 20, height: 20)
            .background(BoardTheme.accessibleBlue, in: RoundedRectangle(cornerRadius: 3, style: .continuous))
            .accessibilityLabel("Accessible platform")
    }
}

// MARK: - Footer, messages, rules

struct ExpressLegend: View {
    var body: some View {
        HStack(alignment: .center, spacing: 12) {
            ExpressBolt()
                .fill(BoardTheme.white)
                .frame(width: 9, height: 19)
            Grid(alignment: .leading, horizontalSpacing: 10, verticalSpacing: 3) {
                GridRow {
                    Text("En").foregroundStyle(BoardTheme.white)
                    Text("Express train - will skip some stations").foregroundStyle(BoardTheme.white)
                }
                GridRow {
                    Text("Fr").foregroundStyle(BoardTheme.frenchGrey)
                    Text("Train express - sautera certaines stations").foregroundStyle(BoardTheme.frenchGrey)
                }
            }
            .font(.system(size: 12.5, weight: .semibold))
            .lineLimit(1)
            .minimumScaleFactor(0.75)
        }
        .padding(.horizontal, BoardTheme.horizontalPadding)
        .padding(.top, 8)
        .padding(.bottom, 4)
        .frame(maxWidth: .infinity, alignment: .leading)
    }
}

struct BoardMessage: View {
    let text: String
    var isLoading: Bool = false

    var body: some View {
        HStack(spacing: 10) {
            if isLoading {
                ProgressView().tint(BoardTheme.white)
            }
            Text(text)
                .font(.system(size: 15, weight: .semibold))
                .foregroundStyle(BoardTheme.frenchGrey)
        }
        .frame(maxWidth: .infinity, minHeight: 64)
        .padding(.horizontal, BoardTheme.horizontalPadding)
    }
}

struct DottedRule: View {
    var body: some View {
        HorizontalLine()
            .stroke(BoardTheme.dots, style: StrokeStyle(lineWidth: 1.6, lineCap: .round, dash: [0.1, 3.6]))
            .frame(height: 1.6)
            .padding(.horizontal, BoardTheme.horizontalPadding)
    }
}

struct HorizontalLine: Shape {
    func path(in rect: CGRect) -> Path {
        var path = Path()
        path.move(to: CGPoint(x: rect.minX, y: rect.midY))
        path.addLine(to: CGPoint(x: rect.maxX, y: rect.midY))
        return path
    }
}

/// The slanted lightning bolt used for express trips.
struct ExpressBolt: Shape {
    func path(in rect: CGRect) -> Path {
        let w = rect.width, h = rect.height
        var path = Path()
        path.move(to: CGPoint(x: rect.minX + w * 0.78, y: rect.minY))
        path.addLine(to: CGPoint(x: rect.minX + w * 0.10, y: rect.minY + h * 0.58))
        path.addLine(to: CGPoint(x: rect.minX + w * 0.50, y: rect.minY + h * 0.55))
        path.addLine(to: CGPoint(x: rect.minX + w * 0.22, y: rect.maxY))
        path.addLine(to: CGPoint(x: rect.minX + w * 0.90, y: rect.minY + h * 0.40))
        path.addLine(to: CGPoint(x: rect.minX + w * 0.50, y: rect.minY + h * 0.43))
        path.closeSubpath()
        return path
    }
}

/// Front view of a train with rails underneath, as in the board's title bar.
struct TrainFrontIcon: Shape {
    func path(in rect: CGRect) -> Path {
        let w = rect.width, h = rect.height
        var path = Path()

        // Body.
        let body = CGRect(x: rect.minX + w * 0.08, y: rect.minY, width: w * 0.84, height: h * 0.74)
        path.addRoundedRect(in: body, cornerSize: CGSize(width: w * 0.22, height: w * 0.22))

        // Windscreen (cut out with even-odd fill).
        let window = CGRect(x: body.minX + w * 0.14, y: body.minY + h * 0.12,
                            width: body.width - w * 0.28, height: h * 0.26)
        path.addRoundedRect(in: window, cornerSize: CGSize(width: w * 0.06, height: w * 0.06))

        // Headlights.
        let lightSize = w * 0.16
        path.addEllipse(in: CGRect(x: body.minX + w * 0.14, y: body.maxY - h * 0.2, width: lightSize, height: lightSize))
        path.addEllipse(in: CGRect(x: body.maxX - w * 0.14 - lightSize, y: body.maxY - h * 0.2, width: lightSize, height: lightSize))

        // Rails.
        let railTop = rect.minY + h * 0.80
        var rails = Path()
        rails.move(to: CGPoint(x: rect.minX + w * 0.30, y: railTop))
        rails.addLine(to: CGPoint(x: rect.minX + w * 0.08, y: rect.maxY))
        rails.move(to: CGPoint(x: rect.maxX - w * 0.30, y: railTop))
        rails.addLine(to: CGPoint(x: rect.maxX - w * 0.08, y: rect.maxY))
        path.addPath(rails.strokedPath(StrokeStyle(lineWidth: max(1.5, w * 0.09), lineCap: .round)))

        return path
    }
}

// MARK: - Sample (made up, modelled on the Union Station screen)

#if DEBUG
extension Station {
    static let unionSample = Station(code: "UN", name: "Union Station", latitude: 43.6452, longitude: -79.3806,
                                     lineCodes: ["LW", "MI", "KI", "BR", "RH", "ST", "LE"], accessible: true)
}

extension BoardRow {
    /// Union's board with trains due from `now`: a platform posted, "Wait" for a
    /// train still without one, the countdown to the next ones' ("5m", "29m"), "-"
    /// for those over an hour away, an express, a delay and a cancellation.
    static func unionSample(now: Date) -> [BoardRow] {
        // On half minutes, so the countdowns don't sit on the edge of a minute.
        func time(_ minutes: Double) -> Date { now.addingTimeInterval(minutes * 60) }
        func row(_ number: String, _ line: String, _ name: String, _ stops: [String], in minutes: Double,
                 late: Double = 0, platform: String? = nil, express: Bool = false) -> BoardRow {
            BoardRow(tripNumber: number, lineCode: line, lineName: name, destination: name, stops: stops,
                     scheduled: time(minutes), expected: time(minutes + late), platform: platform,
                     isExpress: express, isCancelled: false)
        }
        let west = ["Exhibition", "Mimico", "Long Branch", "Port Credit", "Clarkson", "Oakville", "Bronte",
                    "Appleby", "Burlington", "Aldershot"]
        let westExpress = ["Exhibition", "Port Credit", "Oakville", "Burlington", "Aldershot"]
        let east = ["Danforth", "Scarborough", "Eglinton", "Guildwood", "Rouge Hill", "Pickering", "Ajax",
                    "Whitby", "Oshawa"]
        var cancelled = row("7324", "ST", "Stouffville", ["Kennedy", "Agincourt", "Milliken", "Unionville",
                                                          "Centennial", "Markham", "Mount Joy"], in: 52.5)
        cancelled.isCancelled = true
        cancelled.reasonEnglish = "Mechanical problem"
        cancelled.reasonFrench = "Problème mécanique"
        return [
            row("1875", "LW", "Lakeshore West", west, in: 2.5, platform: "7, 8"),
            row("9026", "LE", "Lakeshore East", east, in: 6.5),
            row("3777", "KI", "Kitchener", ["Bloor", "Weston", "Etobicoke North", "Malton", "Bramalea",
                                            "Brampton Innovation District", "Mount Pleasant", "Georgetown"],
                in: 14.5),
            row("1877", "LW", "Lakeshore West", westExpress, in: 38.5, express: true),
            row("6325", "BR", "Barrie", ["Downsview Park", "Rutherford", "Maple", "King City", "Aurora",
                                         "Newmarket", "East Gwillimbury", "Bradford", "Barrie South",
                                         "Allandale Waterfront"], in: 41.5, late: 7),
            cancelled,
            row("9030", "LE", "Lakeshore East", east, in: 71.5),
            row("8211", "RH", "Richmond Hill", ["Oriole", "Old Cummer", "Langstaff", "Gormley", "Bloomington"],
                in: 84.5),
            row("1881", "LW", "Lakeshore West", west, in: 98.5),
        ]
    }
}

/// Union's board with made-up trains due now, at any hour (`-debugScene boardSample`):
/// the simulator's screenshots at night otherwise only have the timetable's trains,
/// with no platforms or countdowns.
struct BoardSample: View {
    @State private var now = Date()

    var body: some View {
        ScrollView {
            BoardView(rows: BoardRow.unionSample(now: now), station: .unionSample, now: now)
                .padding(12)
        }
        .background(Color(white: 0.12))
    }
}

#Preview("Union board") {
    BoardSample()
}
#endif
