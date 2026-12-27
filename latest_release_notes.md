## SmartOneg v2.1.0

### Away mode can now do nothing at all
- **A new choice when you set up away mode:** *Make it look lived-in* (what away mode has always done) or **Do nothing**.
- **With Do nothing, SmartOneg leaves the house alone** on the Shabbosim and Yom Tov you're away, erev and Motzei included: no schedules, reminders or thermostat changes, no Home Assistant automations triggered or switched off, and Child Lock stays off. Anything Home Assistant or Lutron runs on its own keeps working.
- **Made for a building that's secure anyway,** or a home whose own automations turn everything off once you leave.
- It works with every *How long* option, turns itself off when your time away ends, and the app remembers which one you picked last time.

### Ecobee through Home Assistant
- **Resume program works on an Ecobee paired with HomeKit.** Through Home Assistant's HomeKit Controller, "Resume program" did nothing and the hold stayed. It now clears the hold, and the thermostat goes back to its own schedule.
- **Home, Away and Sleep.** Those same thermostats now offer their comfort modes in rules, scenes and on the device row. Re-import the thermostat once (Settings → Home Assistant) to pick them up. Custom Ecobee comfort settings aren't available over HomeKit.
- **No false alarms after a resume.** A thermostat running its own schedule was reported as a manual change, and with Child Lock on, the app kept re-sending the resume. That's fixed, and the device row no longer flashes 0° right after a resume.

### Clearer previews
- **A Shabbos preview shows just that Shabbos.** With away mode lighting weeknights, the dashboard and calendar previews pulled in the trip's weekday evenings, some at the wrong time. Those evenings still run; they're just no longer listed under Shabbos.
- **The schedule editor shows your rules as written,** not away mode's randomized version of them.

### Calmer banners and cards
- **Banners stay put.** The away mode banner, and the others at the top of the screen, no longer slide in again every time you switch pages.
- **Short banners on phones.** On a narrow screen a banner shows a short version, like "Away · Dec 29 → Jan 4", instead of a sentence cut off with "…".
- **Tidier mode cards.** The guest mode and away mode cards on the dashboard now say what's happening in one short line, so they sit evenly side by side.

### Under the hood
- **Updated the Hebrew calendar library** (@hebcal/core 6.17.2). Zmanim, Shabbos and Yom Tov times are unchanged. On the last days of Chanukah, the calendar now lists Rosh Chodesh Teves before the Chanukah candles.
