# Generative UI

Generative UI lets an agent answer with a small interactive view, such as a calculator, a chart, or a comparison you can adjust, right inside its message. It works in [Home](/guide/home-and-memory), sessions, and task conversations.

## Turn it on

Open **Agent Settings → Generative UI**, turn on **Enable generative UI**, and **Save**. It is off by default. The agent can use views from its next run and decides when one helps; you can also ask for one.

Turning it off shows existing views as code. Every view has a **Source** toggle with the HTML the agent wrote.

## What views can do

Views are HTML, CSS, and JavaScript written by the agent. They follow your light or dark theme and keep working after reload. What you type into a view is not saved.

- **Suggest a message.** A button can draft a message in the composer. Nothing is sent until you send it, and text you already wrote is kept.
- **Open a link.** Carmel Agent shows the full address and asks before opening it in a new tab.

Charts use a bundled copy of [Chart.js](https://www.chartjs.org), with hover tooltips and colors chosen to stay distinct for color-blind readers. Carmel Agent loads it only for views that contain a chart.

Views cannot load anything from the internet, including other libraries, fonts, and images. See the [security model](/reference/security#generated-views) for how they are isolated.

## Outside the chat

- **[Shared conversations](/guide/chat#sharing-a-conversation)** show views if the agent had generative UI on when you shared or last updated the link. Visitors can use a view, but not suggest messages.
- **[Messaging apps](/guide/messaging-apps)** receive a link to Home in place of each view.
