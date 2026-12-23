import { z } from 'zod'
import type { Localized, TemplateId } from './templates'

// Who Lovbase is for: startups of one to ten people, whatever they make. The product is narrowed by the
// jobs every startup shares (customers, feedback, investors, hiring), not by industry.
//
// The other kinds below are not offered to anyone new. Their public pages stay up for search, and
// accounts that chose one keep it. Do not add more.
//
// One table feeds the three places that need it: the home page (what to build first), the agent
// (what this account's business is) and the public `/for/<id>` pages. The ids are URL slugs and are
// stored on profiles, so rename one only with a redirect and a migration.

export type Starter = { title: Localized; prompt: Localized }

export type TeamKind = {
  id: string
  /** As a choice: "What kind of team are you?" */
  name: Localized
  /** The page's own title and search description. */
  headline: Localized
  summary: Localized
  /** What usually goes wrong with spreadsheets here, and what the app does instead. */
  points: readonly { title: Localized; body: Localized }[]
  /** Prompts that build something useful as they stand. */
  starters: readonly Starter[]
  /** Built-in templates, the best fit first. */
  templates: readonly TemplateId[]
}

export const teamKinds = [
  {
    id: 'startups',
    name: { en: 'Startup', zh: '创业公司' },
    headline: { en: 'Startup tools that keep up while you figure it out', zh: '创业团队的工具，跟着你们一起变' },
    summary: {
      en: 'Early customers, their feedback, investors and hiring in one place, whatever your startup makes. Say what you need, use it today, change it as you learn.',
      zh: '早期客户、用户反馈、投资人和招聘放在一个地方，不管你们做什么行业。说清楚要什么，当天就能用，边做边改。',
    },
    points: [
      {
        title: { en: 'Nobody has to write code', zh: '团队里不需要有人写代码' },
        body: { en: 'The person who needs the tool describes it and gets it. If you do have engineers, they stay on the product.', zh: '谁需要工具，谁自己描述就能做出来。有工程师的团队，也不用为它打断产品开发。' },
      },
      {
        title: { en: 'One place instead of five subscriptions', zh: '一个地方，代替五份订阅' },
        body: { en: 'Customers, feedback and candidates live in apps you shape yourself, and the price does not go up with each person you hire.', zh: '客户、反馈、候选人都在你自己定的应用里，每多招一个人也不会多收一份钱。' },
      },
      {
        title: { en: 'It keeps up when the process changes', zh: '流程变了，工具跟着变' },
        body: { en: 'Rename a stage, add a field, split a table. What you already entered stays, and any change to the structure can be undone.', zh: '改个阶段名、加个字段、拆一张表都行。已经录入的数据还在，每次结构改动都能撤销。' },
      },
    ],
    starters: [
      {
        title: { en: 'Early customer tracker', zh: '早期客户跟踪' },
        prompt: { en: 'Track our early customers: company, contact, plan, stage from first call to paying, last conversation and next step, with an owner for each.', zh: '跟踪我们的早期客户：公司、联系人、套餐、从首次沟通到付费的阶段、最近一次沟通和下一步，每个客户有负责人。' },
      },
      {
        title: { en: 'Feedback and feature requests', zh: '反馈与需求池' },
        prompt: { en: 'Collect product feedback: who asked, what they need, how many customers want it, priority and status, linked to the customer it came from.', zh: '收集产品反馈：谁提的、需要什么、有多少客户想要、优先级和状态，并关联到对应客户。' },
      },
      {
        title: { en: 'Investor updates', zh: '投资人跟进' },
        prompt: { en: 'Manage our fundraising: investors, contact person, stage, amount discussed, last meeting notes and the next follow-up date.', zh: '管理融资进度：投资人、联系人、阶段、讨论金额、最近会议记录和下次跟进日期。' },
      },
    ],
    templates: ['crm', 'helpdesk', 'recruiting', 'projects'],
  },
  {
    id: 'online-stores',
    name: { en: 'Online store or brand', zh: '电商与品牌' },
    headline: { en: 'Stock, orders and returns for a small online store', zh: '小电商团队的库存、订单与退换货' },
    summary: {
      en: 'Inventory, purchasing and customer service for small e-commerce teams. Import the spreadsheet you use now and work from live stock counts.',
      zh: '给小电商团队用的库存、采购和售后系统。导入现在用的表格，直接按实时库存干活。',
    },
    points: [
      {
        title: { en: 'Stock counts everyone can trust', zh: '大家都信得过的库存数' },
        body: { en: 'Every receipt, shipment and adjustment is a line in the history, so the count on screen can be explained.', zh: '每次入库、出库、调整都有记录，屏幕上的数字说得清来历。' },
      },
      {
        title: { en: 'Reorder before you run out', zh: '断货之前就补货' },
        body: { en: 'Set a reorder point per product and see what is low, who supplies it and what is already on its way.', zh: '给每个商品设补货点，哪些快没了、找谁进货、哪些已经在路上，一眼看清。' },
      },
      {
        title: { en: 'Returns that do not get lost', zh: '退换货不再漏单' },
        body: { en: 'Log each return with its order, reason and status, and see which products come back most.', zh: '每笔退换货都对应订单、原因和状态，还能看出哪些商品退得最多。' },
      },
    ],
    starters: [
      {
        title: { en: 'Stock with reorder alerts', zh: '带补货提醒的库存' },
        prompt: { en: 'Track stock for our online store: products with SKU, supplier and reorder point, every movement in and out, and a list of what is running low.', zh: '管理网店库存：商品带 SKU、供应商和补货点，记录每一次出入库，并列出快要缺货的商品。' },
      },
      {
        title: { en: 'Returns and refunds', zh: '退换货登记' },
        prompt: { en: 'Log returns: order number, customer, product, reason, condition, refund amount and status, with a summary of the most returned products.', zh: '登记退换货：订单号、客户、商品、原因、成色、退款金额和状态，并汇总退货最多的商品。' },
      },
      {
        title: { en: 'Influencer and partner list', zh: '达人与合作方名单' },
        prompt: { en: 'Manage creators we work with: channel, followers, contact, product sent, fee, post date, result and whether to work together again.', zh: '管理合作达人：平台、粉丝数、联系方式、寄出的商品、费用、发布日期、效果，以及是否继续合作。' },
      },
    ],
    templates: ['inventory', 'helpdesk', 'crm', 'product-3d'],
  },
  {
    id: 'agencies',
    name: { en: 'Agency or studio', zh: '代理公司与工作室' },
    headline: { en: 'Clients, projects and hours for a small agency', zh: '小型代理公司的客户、项目与工时' },
    summary: {
      en: 'Client, project and billable-hour tracking for small agencies and studios. See what is due, what is over budget and what still has to be invoiced.',
      zh: '给小型代理公司和工作室用的客户、项目与计费工时系统。哪些快到期、哪些超预算、哪些还没开票，一目了然。',
    },
    points: [
      {
        title: { en: 'Know which projects make money', zh: '知道哪个项目真的赚钱' },
        body: { en: 'Hours logged against a budget show where a retainer is being overrun while there is still time to talk about it.', zh: '工时对着预算记，合同快超了能早点发现，还来得及谈。' },
      },
      {
        title: { en: 'Nothing billable slips through', zh: '该收的钱不漏' },
        body: { en: 'Finished work that has not been invoiced is a list, not something to remember at the end of the month.', zh: '做完还没开票的工作自动成一张清单，不用月底靠回忆。' },
      },
      {
        title: { en: 'Everyone sees the same plan', zh: '所有人看同一份计划' },
        body: { en: 'Account, design and delivery work from one board, and freelancers can sign in without another paid seat.', zh: '客户、设计、交付用同一个看板，外包伙伴也能登录，不用再买一个席位。' },
      },
    ],
    starters: [
      {
        title: { en: 'Projects and retainers', zh: '项目与长期合约' },
        prompt: { en: 'Manage client projects and retainers: client, scope, monthly hours, budget, deadline, status and owner, with a view of what is due this week.', zh: '管理客户项目和长期合约：客户、范围、每月工时、预算、截止日期、状态和负责人，并能看到本周到期的内容。' },
      },
      {
        title: { en: 'Time tracking', zh: '工时记录' },
        prompt: { en: 'Log hours by person, client and project, mark them billable or not, and show hours used against the budget of each project.', zh: '按人、客户和项目记录工时，标记是否计费，并显示每个项目的工时与预算对比。' },
      },
      {
        title: { en: 'Quotes and invoices', zh: '报价与开票' },
        prompt: { en: 'Create quotes with line items, turn accepted ones into invoices, record payments and show which invoices are overdue.', zh: '做带明细的报价单，客户接受后转成账单，记录收款，并显示哪些账单已逾期。' },
      },
    ],
    templates: ['projects', 'crm', 'ledger', 'recruiting'],
  },
  {
    id: 'services',
    name: { en: 'Service business', zh: '服务型公司' },
    headline: { en: 'Bookings, clients and jobs for a small service business', zh: '小型服务公司的预约、客户与工单' },
    summary: {
      en: 'Appointments, client records and job tracking for clinics, studios, salons and field-service teams. One calendar, no double bookings.',
      zh: '给诊所、工作室、美业和上门服务团队用的预约、客户档案与工单系统。一张日程，绝不重复预约。',
    },
    points: [
      {
        title: { en: 'No double bookings', zh: '不会重复预约' },
        body: { en: 'The bookings template refuses two appointments for the same person or room at the same time, whoever enters them.', zh: '预约模板会直接拒绝同一个人或同一房间的时间冲突，不管是谁录入的。' },
      },
      {
        title: { en: 'The history is there when they come back', zh: '老客户回来，记录都在' },
        body: { en: 'Past visits, notes and preferences sit with the client instead of in one colleague’s memory.', zh: '过往到访、备注和偏好都跟着客户档案走，而不是只在某个同事脑子里。' },
      },
      {
        title: { en: 'Usable from the van', zh: '在外面也能用' },
        body: { en: 'Apps open in a phone browser, so a job can be updated on site.', zh: '应用在手机浏览器里就能打开，现场就能更新工单。' },
      },
    ],
    starters: [
      {
        title: { en: 'Appointments by staff', zh: '按人员排预约' },
        prompt: { en: 'Manage appointments: services with length and price, staff and their working hours, clients, and a day view per person that never allows two bookings at once.', zh: '管理预约：服务项目带时长和价格、员工及其工作时间、客户，每人一份日程视图，同一时段不能重复预约。' },
      },
      {
        title: { en: 'Job sheets for the field', zh: '上门服务工单' },
        prompt: { en: 'Track field jobs: customer, address, what needs doing, assigned technician, scheduled date, parts used, status and whether it has been invoiced. Must work well on a phone.', zh: '管理上门工单：客户、地址、服务内容、指派的师傅、预约日期、用料、状态和是否已开票，手机上要好用。' },
      },
      {
        title: { en: 'Client records', zh: '客户档案' },
        prompt: { en: 'Keep client records with contact details, visit history, notes, packages bought and sessions left.', zh: '建立客户档案：联系方式、到访记录、备注、购买的套餐和剩余次数。' },
      },
    ],
    templates: ['booking', 'crm', 'helpdesk', 'ledger'],
  },
  {
    id: 'wholesale',
    name: { en: 'Wholesale or distribution', zh: '批发与分销' },
    headline: { en: 'Orders, stock and suppliers for a small wholesaler', zh: '小型批发商的订单、库存与供应商' },
    summary: {
      en: 'Order, purchasing and stock tracking for small wholesale and distribution teams, from the quote to the last partial delivery.',
      zh: '给小型批发与分销团队用的订单、采购和库存系统，从报价一直管到最后一次分批发货。',
    },
    points: [
      {
        title: { en: 'Every order has a state', zh: '每张订单都有状态' },
        body: { en: 'Quoted, confirmed, part-shipped, delivered, paid. Anyone can answer the customer without asking around.', zh: '已报价、已确认、部分发货、已送达、已付款。谁接电话都能答上来，不用到处问。' },
      },
      {
        title: { en: 'Partial deliveries add up', zh: '分批收发对得上' },
        body: { en: 'The inventory template receives purchase orders in parts and keeps what is still outstanding.', zh: '库存模板支持采购单分批收货，还差多少一直记着。' },
      },
      {
        title: { en: 'Prices per customer, written down', zh: '客户价格有据可查' },
        body: { en: 'Agreed prices live next to the customer, not in an old email thread.', zh: '谈好的价格就记在客户名下，不用翻旧邮件。' },
      },
    ],
    starters: [
      {
        title: { en: 'Orders from quote to delivery', zh: '从报价到送达的订单' },
        prompt: { en: 'Manage wholesale orders: customer, line items with quantity and price, status from quoted to delivered, partial shipments and what is still owed.', zh: '管理批发订单：客户、带数量和价格的明细、从报价到送达的状态、分批发货，以及还欠多少货款。' },
      },
      {
        title: { en: 'Purchase orders', zh: '采购单' },
        prompt: { en: 'Track purchase orders to suppliers: items, quantities, expected date, what has arrived so far and which orders are late.', zh: '跟踪给供应商的采购单：商品、数量、预计到货日、已到多少，以及哪些订单延期。' },
      },
      {
        title: { en: 'Customer price lists', zh: '客户价格表' },
        prompt: { en: 'Keep price lists per customer: product, agreed price, minimum quantity, valid until, and flag the ones about to expire.', zh: '按客户维护价格表：商品、协议价、起订量、有效期，并标出快到期的价格。' },
      },
    ],
    templates: ['inventory', 'crm', 'helpdesk', 'ledger'],
  },
] as const satisfies readonly TeamKind[]

export type TeamKindId = (typeof teamKinds)[number]['id']

/** For everyone the list does not name. It has starters but no public page. */
export const OTHER_TEAM = 'other' as const
export const otherStarters: readonly Starter[] = [
  {
    title: { en: 'Customers and follow-ups', zh: '客户与跟进' },
    prompt: { en: 'Keep our customers, contacts and follow-ups in one place, with a status, an owner and the next step for each customer.', zh: '把客户、联系人和跟进记录放在一起，每个客户有状态、负责人和下一步。' },
  },
  {
    title: { en: 'Requests and approvals', zh: '申请与审批' },
    prompt: { en: 'Let the team submit requests with an amount and a reason, and let a manager approve or reject them, keeping a record of who decided and when.', zh: '团队成员提交申请，写明金额和原因，由负责人批准或驳回，并记录谁在什么时候做的决定。' },
  },
  {
    title: { en: 'Team tasks', zh: '团队任务' },
    prompt: { en: 'Track team tasks with an owner, due date, priority and status, and show each person what is due this week.', zh: '跟踪团队任务：负责人、截止日期、优先级和状态，并让每个人看到自己本周要完成的事。' },
  },
]
export const otherTemplates: readonly TemplateId[] = ['crm', 'projects', 'ledger']

export type TeamId = TeamKindId | typeof OTHER_TEAM
export const TEAM_IDS: TeamId[] = [...teamKinds.map((k) => k.id), OTHER_TEAM]

/** The one kind new accounts are for, and what an account that has not said gets. */
export const FOCUS_TEAM = teamKinds[0]
/** What settings offers: the focus, "something else", and whatever the account already chose. */
export const teamChoices = (current: TeamId | null): TeamId[] =>
  TEAM_IDS.filter((id) => id === FOCUS_TEAM.id || id === OTHER_TEAM || id === current)

export const teamKindById = (id: string | null | undefined): TeamKind | undefined => teamKinds.find((k) => k.id === id)
export const startersFor = (id: string | null | undefined): readonly Starter[] =>
  id === OTHER_TEAM ? otherStarters : (teamKindById(id) ?? FOCUS_TEAM).starters
export const templatesFor = (id: string | null | undefined): readonly TemplateId[] =>
  id === OTHER_TEAM ? otherTemplates : (teamKindById(id) ?? FOCUS_TEAM).templates

// ── What an account says about its team ──

export const CURRENCIES = ['USD', 'EUR', 'GBP', 'HKD', 'SGD', 'AUD', 'CAD', 'NZD', 'JPY', 'CNY', 'TWD', 'INR'] as const

/** One line: these go into the agent's prompt, and a pasted line break has no meaning there. */
const line = (max: number) => z.string().transform((s) => s.replace(/\s+/g, ' ').trim()).pipe(z.string().max(max))

export const teamProfileInput = z.object({
  /** Empty when they would rather not say. */
  name: line(80),
  kind: z.enum(TEAM_IDS).nullable(),
  currency: z.enum(CURRENCIES).nullable(),
  /** What they do, in their own words. */
  about: line(500),
})
export type TeamProfile = z.infer<typeof teamProfileInput>
export const EMPTY_TEAM: TeamProfile = { name: '', kind: null, currency: null, about: '' }
