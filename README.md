# Meetings

A meeting secretary for RollRook. It joins your Google Meet and Zoom meetings in a browser of its own, records each speaker, transcribes on your Mac and writes the minutes; you can send it by link, invite it to meetings on your calendar, or ask the assistant to. Every calendar event with a Meet, Zoom, Teams or Webex link is listed once it starts, whether or not the secretary went, so meetings it did not attend still take pasted minutes and your Markdown notes, and each meeting has a short index such as `MTG-0042` to mention it to the assistant with `@`.

![The meetings page](screenshots/page-detail-light.png)

Each past meeting is labelled with how it went: **Recorded**, **Minutes** (pasted), **Did not join** (the secretary was not let in) or **Not attended**.

![Meetings from the calendar nobody sent the secretary to](screenshots/page-unattended-light.png)

## Usage

    npm install
    npm run dev          # the views against a mock RollRook, with made-up meetings
    npm test
    npm run pack         # rollrook.meetings-2.3.0.rrplugin

`npm run link` loads the plugin into a running RollRook from this folder; `npm run screenshots` renders the pictures in `screenshots/`.

## Meetings from the calendar

A calendar meeting is kept as a meeting of its own when it starts, with its index given then, rather than merged with the calendar each time the list is read: the index, pasted minutes and notes need a stable home, mentions and the assistant's tools read the kept meetings without waiting on the calendar, and a meeting stays when the calendar later drops it. On launch, and every ten minutes, the past 30 days are read so meetings from while RollRook was closed are kept too.

- Each occurrence of a recurring event is its own meeting, known by the event's id and the occurrence's start.
- The secretary sent later to the same occurrence, or to the same link at about that time, goes on as that meeting; a meeting added by hand with the same link, or the same title within 15 minutes, is added to it. Neither makes a second one.
- An event moved within its day is followed. One deleted or cancelled ("Canceled:" in Exchange) is let go unless you wrote notes or minutes in it. A meeting you delete is not kept again.
- All-day events and events without a meeting link are left out. Declined events are kept: the calendar API gives each guest's answer but not which guest is you, so delete them if you do not want them.

See the [RollRook plugin SDK](https://github.com/rollrook-ai/rollrook-sdk) for the APIs the plugin uses.
