/**
 * Changelog shown in the sidebar's What's new dialog, newest first.
 * Add a new entry at the top when a user-facing change ships. Keep about two
 * months of entries; drop older ones from the bottom.
 */
export type WhatsNewSection = {
  label: "New" | "Improved" | "Changed" | "Fixed";
  items: string[];
};

export type WhatsNewEntry = {
  /** ISO date (YYYY-MM-DD) the change went live. */
  date: string;
  sections: WhatsNewSection[];
};

export const WHATS_NEW: WhatsNewEntry[] = [
  {
    date: "2026-12-25",
    sections: [
      {
        label: "New",
        items: [
          "Backfeed now helps find leads. Agents that search by job title also look for people who recently commented on posts about what you sell, or posted themselves. Their invites go out first.",
        ],
      },
      {
        label: "Changed",
        items: [
          "If you switch the LinkedIn account on an agent, new people are contacted from the new account. People it already contacted stay with the old one.",
          "When you import a list, people you already have as leads stay with their current agent. You see how many were left out.",
          "Intent Signals agents count comments on a competitor's posts, not likes.",
        ],
      },
      {
        label: "Improved",
        items: [
          "When you stop a lead, pause an agent or raise a daily limit, the people already waiting move up.",
          "Agents tell you when LinkedIn limits or pauses your search, or shows nobody. A failed search runs again the same day.",
          "Agents read locations and job titles better. One that looks for founders now also finds CEOs and owners.",
          "Restrictions recognize more company names, including names in other scripts and company links. Lines Omentir can't read stay in the box.",
          "When you press Send message now and it can't go out, you see the reason.",
          "If Leads or Agents can't load, you get a Try again button instead of an empty page.",
          "Agent API and MCP: your assistant can go through all queued messages and conversations, not only the first 200 and 100.",
          "Daily lead checks are shared between all the agents in a workspace. Before, the first few could use them all and the rest found nobody.",
          "The Connect LinkedIn page is shorter and uses your color theme.",
        ],
      },
      {
        label: "Fixed",
        items: [
          "When LinkedIn doesn't confirm an invite or message, Omentir checks whether it went out before sending again. Leads that were stuck on this continue.",
          "The AI no longer starts writing again after a lead says no, after you stop them, or once the conversation is yours.",
          "Leads no longer get the next follow-up while their reply is still unread.",
          "Someone who is in two campaigns gets one invite.",
          "One lead or reply with an error no longer holds up the others.",
          "The AI follow-up switch in Settings now works. When it's off, AI doesn't write to people who stay silent.",
          "Outreach you write yourself can have more than three messages. Any message after the third was not saved before, so add it again.",
          "Agents that ask for a company size, such as 10 to 60 employees, no longer turn away everyone.",
          "People imported with only a LinkedIn link are invited. They used to be skipped.",
          "Text you typed in agent setup is kept when you press Continue, even if you didn't press Enter.",
          "When LinkedIn asks for a second check while you connect, you see that check instead of a wrong code error.",
          "You can see and disconnect your LinkedIn account in Settings without an active plan.",
        ],
      },
    ],
  },
  {
    date: "2026-12-24",
    sections: [
      {
        label: "New",
        items: [
          "Backfeed learns from your own results and adjusts your outreach. It invites the leads most likely to accept and talk first, shapes new AI messages and picks better follow-up times. It's on by default, and you can turn it off in Settings > Automations.",
        ],
      },
      {
        label: "Changed",
        items: [
          "Pipeline on Overview now counts people who replied, not accepted connections. Your number may be lower than before.",
          "When your assistant creates an agent with AI outreach, the AI now replies until a meeting is booked if you have a booking link saved.",
        ],
      },
      {
        label: "Improved",
        items: [
          "Leads from Intent Signals agents now show an intent score, with the product need, authority and freshness behind it. It's in the CSV export too.",
          "Intent Signals agents no longer turn down people with funding or new job news just because the news doesn't mention a need for your product.",
        ],
      },
      {
        label: "Fixed",
        items: [
          "Leads who accepted or replied still count in your totals after you message them yourself.",
          "Editing a sequence through your assistant no longer stops outreach for waiting leads.",
        ],
      },
    ],
  },
  {
    date: "2026-12-23",
    sections: [
      {
        label: "New",
        items: [
          "New agent type: Intent Signals (Alpha). It finds people who fit your ideal customer and whose company just raised money or is hiring, or who started a new job, posted about a topic or engaged with a competitor. Each lead shows the signal, its date and its source.",
          "AI outreach has a Custom AI writing rules switch in agent setup. Write instructions for all steps, or set instructions, example messages and banned phrases for the invite note, each message and AI replies.",
          "Agent API and MCP: your assistant can now create workspaces, manage teammates and restrictions, and edit queued messages. Billing, connecting LinkedIn and creating API keys stay in the app.",
        ],
      },
      {
        label: "Fixed",
        items: [
          "Emails about a lead's reply are sent again. They had been failing since November 16.",
        ],
      },
    ],
  },
  {
    date: "2026-12-22",
    sections: [
      {
        label: "New",
        items: [
          "Settings > Appearance has nine dark color themes. Your choice follows your login and doesn't change your teammates' colors.",
          "Steal Customers setup finds your competitors and lists them for you to tick. You can add a link for any that are missing.",
        ],
      },
      {
        label: "Changed",
        items: [
          "You can cancel your plan inside Omentir instead of on Whop. You keep access until the billing period ends.",
        ],
      },
      {
        label: "Improved",
        items: [
          "Agents that reply until a meeting is booked now send your booking link to warm leads too, not only hot ones.",
          "Messages no longer wait behind a long queue of invites.",
          "The app, login and sign up load faster.",
        ],
      },
      {
        label: "Fixed",
        items: [
          "\"Skip people you're already connected with\" now stops those leads before anything is sent.",
          "The goal and tone you pick in agent setup are now saved.",
          "Tabs left open during an Omentir update no longer fail to save or send.",
        ],
      },
    ],
  },
  {
    date: "2026-12-16",
    sections: [
      {
        label: "Changed",
        items: ["Claude now writes outreach messages and scores leads."],
      },
    ],
  },
  {
    date: "2026-12-15",
    sections: [
      {
        label: "New",
        items: [
          "Workspace has a Team tab. Invite people by email to one workspace. They sign in with their own Omentir login and work on its agents, leads and messages.",
          "AppSumo Solo, Team and Agency include 1, 3 and 10 team seats, you included. On a monthly plan you can invite as many people as you like, and each one needs their own Omentir plan.",
          "Teammates can't see your billing, connect AI assistants or delete the workspace. If you remove someone, any LinkedIn account they connected is disconnected.",
        ],
      },
    ],
  },
  {
    date: "2026-12-13",
    sections: [
      {
        label: "New",
        items: ["What's new in the sidebar lists recent changes to Omentir."],
      },
    ],
  },
  {
    date: "2026-12-12",
    sections: [
      {
        label: "New",
        items: [
          "Settings > Subscription lists your payments: renewals, failed charges with the bank's reason, and refunds. Charges that went through have a PDF receipt you can download.",
          "Settings has a new Data Controls tab. Delete my data removes your LinkedIn connection and its saved session. Your leads, workspaces and messages stay.",
          "Delete my Omentir account removes your account and every workspace you own. It is blocked while your plan still renews, so cancel the plan first.",
        ],
      },
      {
        label: "Improved",
        items: [
          "Settings, Workspace and Assistants are split into tabs. Settings now has its own Automations and Notifications tabs, and Workspace has Company, Product, Sales, Outreach and Delete Workspace.",
          "On the Overview heatmap, hovering a day fades the other days and shows the same tooltip as the activity chart.",
          "The workspace switcher menu now looks like the other menus in the app.",
        ],
      },
    ],
  },
  {
    date: "2026-12-09",
    sections: [
      {
        label: "New",
        items: [
          "AI outreach agents can add an AI-written note to each invite. Turn on Invitation note in the agent setup. It is off by default, so existing agents keep sending invites without a note.",
          "When a note goes out, the first message picks up from it instead of introducing your product again. If a note can't be written, the invite goes out without one.",
          "Agent API and MCP: pass includeNote: true on an AI connect step to turn on invite notes.",
        ],
      },
      {
        label: "Fixed",
        items: [
          "AI drafts no longer fail for leads whose company name looks like a web address, such as VODA.ai.",
        ],
      },
    ],
  },
  {
    date: "2026-12-08",
    sections: [
      {
        label: "Fixed",
        items: [
          "Email login and sign up no longer hang on \"Sign in is taking too long\". You get in without reloading the page.",
        ],
      },
    ],
  },
  {
    date: "2026-12-07",
    sections: [
      {
        label: "Improved",
        items: [
          "Lead search skips people you already rejected, so older agents stop running into them again.",
          "Agents now review candidates whose job title matches exactly before the rest.",
        ],
      },
    ],
  },
  {
    date: "2026-11-26",
    sections: [
      {
        label: "New",
        items: [
          "Settings has a Restrictions tab, which replaces the Blacklist. Add people, companies or countries there and Omentir won't contact them. Agents also skip leads from blocked countries when they search.",
          "An Outreach switch in Settings and on the Workspace page pauses every invite, message and AI reply from that workspace. Agents still find leads, and replies still show up in Messages.",
          "Outreach-only agents can import up to 100 people from a LinkedIn people search link. Sales Navigator links are not supported.",
          "Message steps can be A/B tested. Each lead gets one of two versions, and the agent page shows the reply rate for each.",
          "A campaign can send from more than one connected LinkedIn account. Each lead stays with the same account.",
          "When a lead asks for something the AI can't send, like a PDF, a demo video or a call, Omentir emails you so you can follow up.",
        ],
      },
      {
        label: "Improved",
        items: [
          "Daily invite and message limits now count per LinkedIn account instead of per workspace.",
          "Settings always win over agents: blocked countries and the Outreach switch apply whatever an agent is set to do.",
        ],
      },
      {
        label: "Fixed",
        items: [
          "Opening login or sign up from the homepage, pricing or a blog post no longer shows \"Sign in could not load\".",
        ],
      },
    ],
  },
  {
    date: "2026-11-17",
    sections: [
      {
        label: "Improved",
        items: ["Resetting your password now signs you out on every other device."],
      },
    ],
  },
  {
    date: "2026-11-16",
    sections: [
      {
        label: "Changed",
        items: [
          "Omentir now runs LinkedIn through its own connection. Accounts connected before November 16 show \"reconnect\" and need to be connected once more.",
          "Each LinkedIn account sends through its own proxy in the country it was connected from.",
          "The app now has one dark theme. The light theme is gone.",
        ],
      },
      {
        label: "New",
        items: [
          "One LinkedIn account can be connected under several Omentir logins. Connecting no longer fails with \"already connected to another workspace\".",
        ],
      },
      {
        label: "Improved",
        items: [
          "Leads, Overview and Agents load much faster on big workspaces, because the server now sends only what's on screen.",
          "Leads search waits until you stop typing, and the current page stays visible while the next one loads.",
        ],
      },
    ],
  },
  {
    date: "2026-11-04",
    sections: [
      {
        label: "Fixed",
        items: [
          "Invites and messages to some leads failed with \"provider id is required\" once an agent's lead search had used up the day's profile views. They send again, and leads that were stuck have resumed.",
        ],
      },
    ],
  },
  {
    date: "2026-10-30",
    sections: [
      {
        label: "New",
        items: [
          "The agent page has Overview, Actions and Leads tabs. Overview shows the agent's status, when it next searches and sends, invites waiting on acceptance, results, its search criteria and its outreach steps.",
          "Finishing agent setup now opens the new agent's page.",
        ],
      },
    ],
  },
  {
    date: "2026-10-27",
    sections: [
      {
        label: "Fixed",
        items: [
          "First messages to new connections are no longer blocked when LinkedIn has no chat with that person yet.",
        ],
      },
    ],
  },
];
