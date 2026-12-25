## SmartOneg v2.0.0

### A fresh new look
- **A cleaner, more modern design.** Rounder corners, pill-shaped buttons, softer inputs and a calm, flat background. In dark mode the cards are frosted glass; in light mode they're crisp white. It's the same app with everything in the same place, just lighter and more modern.
- **On desktop in dark mode**, the sidebar is frosted glass from edge to edge.
- **On phones**, the bottom tab bar floats as a glass bar, and **More** is now three dots.
- **The timeline keeps its amber dots**, now softly glowing along a warm rail.
- **Pop-ups are one solid surface**, so headings and footers no longer sit on a differently shaded band.
- **A few new icons**: the Instance card, Shabbos / Yom Tov (a kiddush cup, also used for havdalah) and Child Lock. Everything else looks the way you know it.

### Away mode, rebuilt
- **Simpler to set up.** One question: *how long are you away?* Pick a Shabbos or Yom Tov from one list, a date range, or **Until I turn it off**. Before you turn it on, a plain-English summary tells you exactly what will happen.
- **Weeknights too, if you want.** Check **Also light up the house on weeknights** and, while you're away, a few lights turn on, dimmed, around sunset each weeknight, with a different mix of rooms every night, then go off by bedtime. Choose when you're leaving and when you'll be back, or leave without a return date. It's off by default, so Shabbos and Yom Tov work exactly as before.
- **Never leaves lights on.** Lights away mode turned on go off after havdalah, at the end of your trip, and right away if you turn away mode off yourself.
- **Never fights you or your other automations.** Away mode only turns off lights it turned on itself, and never picks a light that's already on. So a porch or foyer light your Lutron, HomeKit or Home Assistant automation runs keeps doing exactly what that automation says. Come home early and switch on or change a light, and away mode leaves that light alone too.
- **Turns itself off on time.** Away mode used to stay on until you next opened the app, and only then send its "turned off" notification. It now ends right after its last action, and the notification arrives then.
- Weeknight lights never run into Shabbos or Yom Tov: Friday nights and Yom Tov evenings always follow your own schedule.

### Guest mode and away mode together
- **They no longer cancel each other.** Turning on guest mode used to silently switch off away mode (and the other way around), even when they were for different weeks. Now you can have guests this Shabbos and be away next week. Only when both would cover the *same* Shabbos or Yom Tov does the app ask which one you want.

### Clearer rule wording
- **Rules read the way you'd say them.** The **When** line now reads "1 hr 20 min before candle lighting" instead of "before 1 hr 20 min".

### Fixes
- The scene picker in the rule editor is no longer oversized.
- **Printed Sefiras HaOmer sheet:** the small note at the bottom no longer prints on top of the closing *HaRachaman* line.
- The banner for an upcoming away trip now says plainly that it will start on its own.
- When an update is available, the About dialog shows a short summary of what's new, and full release notes are properly formatted instead of raw text.
