import { defaultTitle } from "./seo";
import type { SiteLocale, Translate } from "./site-locale";

/** Simplified Chinese for the pages under /zh, keyed by the English copy it
 *  translates. The English stays where it is, in the components; a string with
 *  no entry here is shown in English. Mock product screens and sample chats
 *  are left out on purpose: the product they show is in English.
 *
 *  Server code only. A client component reads this through useSiteLocale(), so
 *  the table is not bundled into English pages.
 *
 *  site-locale.test.ts fails when a key no longer matches any English copy,
 *  which would otherwise quietly put that line back into English. */
export const ZH: Readonly<Record<string, string>> = {
  // Page titles and descriptions
  [defaultTitle]: "Omentir - 面向创始人和小型销售团队的 AI LinkedIn（领英）获客工具",
  "Omentir finds ICP-fit buyers, drafts LinkedIn outreach from your profile, and helps turn interested replies into booked demos.":
    "Omentir 按理想客户画像找到买家，根据你的资料起草 LinkedIn（领英）消息，并帮你把有意向的回复变成约好的演示。",
  "convert LinkedIn users into customers": "LinkedIn 获客",
  "AI LinkedIn outreach tool": "AI 领英开发客户工具",
  "AI customer discovery": "AI 找客户",
  "book more demos": "预约更多演示",
  "Omentir pricing: 2 months of Pro for $49, Enterprise custom": "Omentir 定价：Pro 前 2 个月 $49，企业版定制",
  "Omentir pricing: Pro $49 a month, Enterprise custom": "Omentir 定价：Pro 每月 $49，企业版定制",
  "Omentir pricing for founders and sales teams running LinkedIn outbound with AI: 2 months of Pro for $49, then $49 a month. Enterprise for teams that need SSO.":
    "Omentir 定价：面向用 AI 做 LinkedIn（领英）客户开发的创始人和销售团队。Pro 前 2 个月 $49，之后每月 $49。需要 SSO 的团队可选企业版。",
  "Omentir pricing for founders and sales teams running LinkedIn outbound with AI: Pro for $49 a month. Enterprise for teams that need SSO.":
    "Omentir 定价：面向用 AI 做 LinkedIn（领英）客户开发的创始人和销售团队。Pro 每月 $49，需要 SSO 的团队可选企业版。",
  "Omentir pricing": "Omentir 定价",
  "LinkedIn outreach pricing": "领英获客工具价格",
  "AI sales software pricing": "AI 销售软件价格",
  "What is Omentir? AI LinkedIn outreach software": "Omentir 是什么？AI LinkedIn（领英）获客软件",
  Home: "首页",

  // Header
  Features: "功能",
  Platform: "平台",
  "All features": "全部功能",
  Integrations: "集成",
  Pricing: "定价",
  "Ask AI": "问 AI",
  "Ask an AI about Omentir": "让 AI 介绍 Omentir",
  "Opens a new chat with the question already typed in.": "会打开一个新对话，问题已经填好。",
  "Book a demo": "预约演示",
  "Sign in": "登录",
  "Get started": "开始使用",
  "Get Started": "开始使用",
  Overview: "概览",
  Menu: "菜单",
  "Open menu": "打开菜单",
  "Close menu": "关闭菜单",
  Close: "关闭",

  // Feature menu
  "Steal Customers": "抢竞品客户",
  "AI LinkedIn outreach": "AI LinkedIn 客户开发",
  "Lead finders": "线索查找",
  "Unified inbox": "统一收件箱",
  "Agent API and MCP": "Agent API 和 MCP",
  Workspace: "工作区",
  "Campaigns and send windows": "外联活动和发送时段",
  "LinkedIn account safety": "LinkedIn 账号安全",
  "Lead groups and scoring": "线索分组和评分",
  "Open source self-hosting": "开源自托管",
  "Reply drafts": "回复草稿",
  "Demo booking": "演示预约",
  "LinkedIn warmup": "LinkedIn 账号预热",
  "Reach your competitors' audience": "触达竞争对手的受众",
  "Messages written for each lead": "给每条线索单独写消息",
  "Buyers that match your profile": "符合你客户画像的买家",
  "Every reply in one place": "所有回复集中在一处",
  "Run Omentir from your AI tools": "在你的 AI 工具里使用 Omentir",

  // Footer
  "More calls with the right people.": "约到更多对的人。",
  Product: "产品",
  Company: "公司",
  Alternatives: "替代方案",
  "Free tools": "免费工具",
  "LinkedIn profile rating": "LinkedIn 主页评分",
  "Improve LinkedIn profile": "优化 LinkedIn 主页",
  "Find leads": "查找线索",
  "Use cases": "使用场景",
  Blogs: "博客",
  Guides: "指南",
  "Open Source": "开源",
  About: "关于",
  Help: "帮助",
  "Minimum Booking Guarantee": "最低预约保证",
  Security: "安全",
  "LinkedIn Account Safety": "LinkedIn 账号安全",
  "Privacy Policy": "隐私政策",
  "Terms of Service": "服务条款",
  "All matchups": "全部对比",
  "Category roundups": "分类汇总",
  "Works with": "支持",
  Follow: "关注",
  Email: "邮箱",
  Legal: "法律信息",
  "Omentir. Open Source, MIT licensed.": "Omentir。开源项目，MIT 许可。",

  // Homepage story
  "Omentir will find you customers": "Omentir 帮你找到客户，",
  "or you pay nothing.": "否则分文不收。",
  "Your next customer is already on LinkedIn.": "你的下一个客户，已经在 LinkedIn 上了。",
  Scroll: "向下滚动",
  "Looking for buyers,": "找买家，",
  "one profile at a time?": "还在一个个翻主页？",
  "Typing the same opener": "同一句开场白，",
  "for the fortieth time?": "已经打了第四十遍？",
  "Follow-ups you meant": "上周就该发的跟进，",
  "to send last week?": "到现在还没发？",
  "A real reply, buried": "一条真心的回复，",
  "under everything else?": "被别的消息埋住了？",
  "which of these would buy?": "哪个才会买？",
  "copy, paste, again": "复制，粘贴，再来一遍",
  "meant to do this Tuesday": "周二就该做的",
  "almost missed this": "差点漏掉这条",
  "So we built": "所以我们做了",
  "Omentir finds people who fit your buyer profile.": "Omentir 找到符合你买家画像的人。",
  "It follows up when they go quiet.": "对方没回复时，它会跟进。",
  "When someone wants to talk, you book the call.": "有人想聊，你来约通话。",
  "leads found": "找到线索",
  "invites sent": "邀请已发",
  "follow-ups sent": "跟进已发",
  "call booked": "通话已约",

  // Homepage sections
  "One place for your": "在一个地方管理",
  "whole LinkedIn pipeline": "整条 LinkedIn 销售管道",
  "See why each lead fits": "看得到每条线索为什么匹配",
  "Sent in each lead's time zone": "按每条线索的时区发送",
  "Daily caps you set": "每日上限由你设定",
  "A draft for every reply": "每条回复都有一份草稿",
  "Run it from Claude, ChatGPT or Cursor": "在 Claude、ChatGPT 或 Cursor 里使用",
  "MIT licensed, on your server": "MIT 许可，部署在你自己的服务器上",
  "Learn more": "了解更多",
  about: "关于",
  "Four steps.": "四个步骤。",
  "You only do the last one.": "你只用做最后一步。",
  You: "你",
  Find: "找人",
  Connect: "建立联系",
  Message: "发消息",
  Book: "约通话",
  "People who fit your buyer profile": "符合你买家画像的人",
  "Invites from your own account": "从你自己的账号发邀请",
  "Follow-ups when they go quiet": "对方没回复时跟进",
  "You take the call": "通话由你亲自来",
  "Run Omentir from Claude or ChatGPT": "在 Claude 或 ChatGPT 里使用 Omentir，",
  "without opening the app": "不用打开应用",
  "Learn more about the Agent API and MCP": "了解 Agent API 和 MCP",
  "Connect Omentir to the tools": "把 Omentir 接入",
  "you already use": "你已经在用的工具",
  "View all integrations": "查看全部集成",
  "Real customers.": "真实客户。",
  "Real numbers.": "真实数字。",
  Customers: "客户",
  "Conversations started": "发起的对话",
  "Meetings booked": "约成的会议",
  "Teams using Omentir": "正在使用 Omentir 的团队",
  "Pricing with a": "定价自带",
  "booking guarantee": "预约保证",
  "Frequently asked questions": "常见问题",

  // Homepage FAQ
  "What does Omentir actually do?": "Omentir 到底是做什么的？",
  "Omentir is an AI sales agent for LinkedIn. It finds buyers that match your ideal customer profile, sends personalized connection requests and messages from your own LinkedIn account, follows up automatically, and collects every reply in one unified inbox sorted by intent.":
    "Omentir 是一个 LinkedIn 上的 AI 销售智能体。它按你的理想客户画像找买家，用你自己的 LinkedIn 账号发送个性化的好友邀请和消息，自动跟进，并把所有回复收进一个按意向排序的统一收件箱。",
  "What exactly do I get?": "我具体能得到什么？",
  "Everything you need to run LinkedIn outbound from one place: AI agents that find and score leads against your ideal customer profile, campaigns that send personalized connection requests, messages, and follow-ups from your account, message drafts you can edit or approve, a unified inbox for every reply, and daily sending limits that help protect your account.":
    "在一个地方做 LinkedIn 客户开发所需的全部功能：AI 智能体按你的理想客户画像查找线索并打分；外联活动用你的账号发送个性化的好友邀请、消息和跟进；消息草稿可以修改，也可以直接批准；统一收件箱收齐每条回复；每日发送上限帮你保护账号。",
  "Is it safe for my LinkedIn account?": "对我的 LinkedIn 账号安全吗？",
  "Omentir enforces daily invite and message limits and sends from your profile at a human pace. Those controls reduce sudden volume spikes, but you still own compliance with LinkedIn's rules.":
    "Omentir 会执行每日邀请和消息上限，并以接近真人的节奏从你的账号发送。这些控制能避免发送量突然暴增，但遵守 LinkedIn 规则的责任仍然在你。",
  "How much does Omentir cost?": "Omentir 多少钱？",
  "Pro is $49 for your first 2 months, then $49/month. It includes one user, one LinkedIn account, 50 AI agents, unlimited leads, 50 campaigns, and API access. Enterprise includes unlimited users, unlimited LinkedIn accounts, and all Pro features, plus SSO, dedicated onboarding, and priority support.":
    "Pro 前 2 个月 $49，之后每月 $49，包含 1 个用户、1 个 LinkedIn 账号、50 个 AI 智能体、不限量线索、50 个外联活动和 API 访问。企业版包含不限用户数、不限 LinkedIn 账号数和 Pro 的全部功能，另有 SSO、专属上手支持和优先支持。",
  "Pro is $49/month. It includes one user, one LinkedIn account, 50 AI agents, unlimited leads, 50 campaigns, and API access. Enterprise includes unlimited users, unlimited LinkedIn accounts, and all Pro features, plus SSO, dedicated onboarding, and priority support.":
    "Pro 每月 $49，包含 1 个用户、1 个 LinkedIn 账号、50 个 AI 智能体、不限量线索、50 个外联活动和 API 访问。企业版包含不限用户数、不限 LinkedIn 账号数和 Pro 的全部功能，另有 SSO、专属上手支持和优先支持。",
  "Is Omentir worth paying for?": "Omentir 值得花钱吗？",
  "Omentir is $49 for your first 2 months, then $49/month, with a minimum of three bookings per week or you pay nothing. If an eligible weekly guarantee is not met, you can apply for a full refund. If one customer is worth more than that to your business, a single conversion can cover the cost. Omentir is for founders who want a consistent LinkedIn outbound pipeline without paying separately for lead databases, sequencing tools, and an SDR team.":
    "Omentir 前 2 个月 $49，之后每月 $49，每周至少 3 个预约，否则不收费。如果符合条件的某一周没有达到保证，你可以申请全额退款。只要一个客户对你的价值高于这个价格，成交一单就能回本。Omentir 适合想要稳定的 LinkedIn 客户开发管道，又不想分别为线索数据库、序列工具和 SDR 团队付费的创始人。",
  "Omentir is $49/month, with a minimum of three bookings per week or you pay nothing. If an eligible weekly guarantee is not met, you can apply for a full refund. If one customer is worth more than that to your business, a single conversion can cover the cost. Omentir is for founders who want a consistent LinkedIn outbound pipeline without paying separately for lead databases, sequencing tools, and an SDR team.":
    "Omentir 每月 $49，每周至少 3 个预约，否则不收费。如果符合条件的某一周没有达到保证，你可以申请全额退款。只要一个客户对你的价值高于这个价格，成交一单就能回本。Omentir 适合想要稳定的 LinkedIn 客户开发管道，又不想分别为线索数据库、序列工具和 SDR 团队付费的创始人。",
  "How long does it take to get started?": "多久能开始用？",
  "Minutes. You connect your LinkedIn account, drop in your website or describe your ideal customer, and launch your first campaign. There is no onboarding call or sales process required.":
    "几分钟。连接你的 LinkedIn 账号，填入你的网站或描述你的理想客户，然后启动第一个外联活动。不需要上手电话，也不用走销售流程。",
  "Who is Omentir built for?": "Omentir 是为谁做的？",
  "Founders, solo operators, and small B2B sales teams that want a predictable outbound pipeline on LinkedIn without hiring SDRs or stitching together databases, sequencers, and inboxes.":
    "创始人、单人团队和小型 B2B 销售团队：想在 LinkedIn 上有一条可预期的客户开发管道，又不想招 SDR，也不想把数据库、序列工具和收件箱东拼西凑。",

  // Pricing cards
  Enterprise: "企业版",
  "3 bookings a week": "每周 3 个预约",
  "Booking guarantee": "预约保障",
  "Your lifetime plan includes everything in Pro.": "你的终身方案已包含 Pro 的全部功能。",
  "For teams of any size": "适合各种规模的团队",
  month: "月",
  "2 months for $49": "前 2 个月共 $49",
  "Then $49/month": "之后每月 $49",
  "New Year offer": "新年特惠",
  "1 month free": "送 1 个月",
  Ends: "倒计时",
  "New Year Offer: Get 1 Month of Omentir for Free": "新年特惠：免费使用 Omentir 1 个月",
  // The offer timer's units: days, hours, minutes, seconds.
  d: "天",
  h: "时",
  m: "分",
  s: "秒",
  "Custom pricing": "定制报价",
  "Your current plan": "你当前的方案",
  "Get Pro": "开通 Pro",
  "Book a call": "预约通话",
  "Everything in Pro, plus": "含专业版全部功能，另有",
  "For solo founders": "适合独立创始人",
  "1 user": "1 个用户",
  "1 LinkedIn account": "1 个 LinkedIn 账号",
  "50 AI agents": "50 个 AI 智能体",
  "Unlimited leads": "不限量线索",
  "50 campaigns": "50 个外联活动",
  "AI campaign automation": "AI 自动化外联活动",
  "API access": "API 访问",
  "Email support": "邮件客服",
  "Managed campaigns": "外联活动代运营",
  "Unlimited users": "不限用户数",
  "Unlimited LinkedIn accounts": "不限 LinkedIn 账号数",
  "Unlimited AI agents": "不限 AI 智能体数",
  "Unlimited campaigns": "不限外联活动数",
  "Single sign-on (SSO)": "单点登录（SSO）",
  "Dedicated onboarding": "专属上手支持",
  "Priority support": "优先支持",
  "Prices are in US dollars. New customers pay $49 for the first 2 months, then $49 a month. Pro renews every month until you cancel. Cancel anytime in Settings, under Subscription, before your renewal date to avoid the next charge. Cancelling does not refund past payments.":
    "价格以美元计。新客户前 2 个月共付 $49，之后每月 $49。Pro 每月自动续订，直到你取消。在续订日之前，随时可以到设置（Settings）的 Subscription 里取消，避免下一次扣款。取消不会退还已支付的款项。",
  "Prices are in US dollars. Pro renews every month until you cancel. Cancel anytime in Settings, under Subscription, before your renewal date to avoid the next charge. Cancelling does not refund past payments.":
    "价格以美元计。Pro 每月自动续订，直到你取消。在续订日之前，随时可以到设置（Settings）的 Subscription 里取消，避免下一次扣款。取消不会退还已支付的款项。",

  // Pricing page
  "LinkedIn provider, billing, and infrastructure limits may apply. Users control sending limits from Settings.":
    "可能受 LinkedIn 服务方、账单和基础设施限制的约束。发送上限由用户在设置（Settings）里调整。",
  "Get started with Omentir": "开始使用 Omentir",
  "See how it works": "看看怎么运作",
  "Which Omentir plan should I start with?": "我该从哪个方案开始？",
  "Choose Pro when you want to start right away. It is $49 for your first 2 months, then $49/month. Choose Enterprise when your team needs SSO, dedicated onboarding, or priority support.":
    "想马上开始，选 Pro：前 2 个月 $49，之后每月 $49。团队需要 SSO、专属上手支持或优先支持，选企业版。",
  "Choose Pro when you want to start right away. It is $49/month. Choose Enterprise when your team needs SSO, dedicated onboarding, or priority support.":
    "想马上开始，选每月 $49 的 Pro。团队需要 SSO、专属上手支持或优先支持，选企业版。",
  "What is included in each plan?": "每个方案包含什么？",
  "Pro includes one user, one LinkedIn account, 50 AI agents, unlimited leads per day, 50 campaigns, AI automated campaigns, API access, and email customer support. Enterprise includes unlimited users, unlimited LinkedIn accounts, all Pro features, plus SSO, dedicated onboarding, and priority support.":
    "Pro 包含 1 个用户、1 个 LinkedIn 账号、50 个 AI 智能体、每天不限量线索、50 个外联活动、AI 自动化外联活动、API 访问和邮件客服。企业版包含不限用户数、不限 LinkedIn 账号数和 Pro 的全部功能，另有 SSO、专属上手支持和优先支持。",
  "What is the booking guarantee?": "预约保证是什么？",
  "You get a minimum of three bookings per week or you pay nothing. If an eligible weekly guarantee is not met, you can apply for a full refund.":
    "每周至少 3 个预约，否则不收费。如果符合条件的某一周没有达到保证，你可以申请全额退款。",
  "How do I get Enterprise?": "怎么开通企业版？",
  "Book a call to discuss your team's SSO, onboarding, and support needs.":
    "预约一次通话，聊聊你们团队在 SSO、上手和支持方面的需求。",
  "Can I self-host Omentir instead of paying?": "我可以自己部署 Omentir 而不付费吗？",
  "Yes. Omentir is open source under the MIT license, and the repository ships with a Docker setup for running it on your own infrastructure with your own Firebase, AI provider, and residential proxy accounts. The paid plans are the managed version: we run the servers, providers, updates, and support for you.":
    "可以。Omentir 以 MIT 许可开源，代码仓库自带 Docker 配置，你可以用自己的 Firebase、AI 服务商和住宅代理账号，把它跑在自己的基础设施上。付费方案是托管版：服务器、服务商对接、更新和支持都由我们负责。",
  "Omentir is $49 for your first 2 months, then $49/month, with a minimum of three bookings per week or you pay nothing. It is for founders who want a consistent LinkedIn outbound pipeline without paying separately for lead databases, sequencing tools, and an SDR team.":
    "Omentir 前 2 个月 $49，之后每月 $49，每周至少 3 个预约，否则不收费。它适合想要稳定的 LinkedIn 客户开发管道，又不想分别为线索数据库、序列工具和 SDR 团队付费的创始人。",
  "Omentir is $49/month, with a minimum of three bookings per week or you pay nothing. It is for founders who want a consistent LinkedIn outbound pipeline without paying separately for lead databases, sequencing tools, and an SDR team.":
    "Omentir 每月 $49，每周至少 3 个预约，否则不收费。它适合想要稳定的 LinkedIn 客户开发管道，又不想分别为线索数据库、序列工具和 SDR 团队付费的创始人。",
  "Can I control sending limits?": "我能控制发送上限吗？",
  "Yes. Omentir is built around safe, human-paced outreach. Users can control sending limits from Settings, and campaigns still respect LinkedIn provider, billing, and infrastructure limits.":
    "可以。Omentir 的设计原则是安全、接近真人节奏的外联。你可以在设置（Settings）里调整发送上限，外联活动仍会受 LinkedIn 服务方、账单和基础设施限制的约束。",
};

const MESSAGES: Record<SiteLocale, Readonly<Record<string, string>> | null> = { en: null, zh: ZH };

/** A lookup from English copy to `locale`, for server components. */
export function siteT(locale: SiteLocale): Translate {
  const messages = MESSAGES[locale];
  return messages ? (text) => messages[text] ?? text : (text) => text;
}
