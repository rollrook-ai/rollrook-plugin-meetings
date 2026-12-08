# Meetings

A meeting secretary for RollRook. It joins your Google Meet and Zoom meetings in a browser of its own, records each speaker, transcribes on your Mac and writes the minutes; you can send it by link, invite it to meetings on your calendar, or ask the assistant to. Meetings it did not attend can be added by hand with minutes pasted from elsewhere, every meeting keeps your own Markdown notes, and each has a short index such as `MTG-0042` to mention it to the assistant with `@`.

![The meetings page](screenshots/page-detail-light.png)

## Usage

    npm install
    npm run dev          # the views against a mock RollRook, with made-up meetings
    npm test
    npm run pack         # rollrook.meetings-2.2.0.rrplugin

`npm run link` loads the plugin into a running RollRook from this folder; `npm run screenshots` renders the pictures in `screenshots/`. The plugin builds against `@rollrook-ai/sdk` from a sibling checkout until the SDK with the browser, models and calendar APIs is published, after which the dependency becomes `^0.8.0`.

See the [RollRook plugin SDK](https://github.com/rollrook-ai/rollrook-sdk) for the APIs the plugin uses.
