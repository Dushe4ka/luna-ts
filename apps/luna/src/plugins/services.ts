/** Статические адреса из документации поставщиков. Список не требует запросов к сервисам. */
export interface Service {
  key: string;
  name: string;
  description: string;
  url: `https://${string}`;
  /** false для открытого доступа и для отдельной привязки токена Яндекса или GitHub. */
  oauth: boolean;
}

export const services: readonly Service[] = [
  // https://developers.notion.com/docs/get-started-with-mcp
  {
    key: "notion",
    name: "Notion",
    description: "Поиск и работа со страницами и базами знаний Notion.",
    url: "https://mcp.notion.com/mcp",
    oauth: true,
  },
  // https://github.com/github/github-mcp-server
  {
    key: "github",
    name: "GitHub",
    description: "Репозитории, задачи и пул-реквесты. Нужен персональный токен GitHub.",
    url: "https://api.githubcopilot.com/mcp/",
    oauth: false,
  },
  // https://github.com/todoist/todoist-mcp
  {
    key: "todoist",
    name: "Todoist",
    description: "Планируйте день, создавайте задачи и следите за сроками.",
    url: "https://ai.todoist.net/mcp",
    oauth: true,
  },
  // https://linear.app/docs/mcp
  {
    key: "linear",
    name: "Linear",
    description: "Задачи, статусы и проекты вашей команды в Linear.",
    url: "https://mcp.linear.app/mcp",
    oauth: true,
  },
  // https://higgsfield.ai/creator-hub/help-center/integrations/how-do-i-connect-higgsfield-to-ai-agent
  {
    key: "higgsfield",
    name: "Higgsfield",
    description: "Изображения и видео. Генерация может расходовать кредиты сервиса.",
    url: "https://mcp.higgsfield.ai/mcp",
    oauth: true,
  },
  // https://exa.ai/mcp
  {
    key: "exa",
    name: "Exa",
    description: "Поиск в интернете без ключа. Действуют лимиты Exa.",
    url: "https://mcp.exa.ai/mcp",
    oauth: false,
  },
  // https://docs.firecrawl.dev/mcp-server/oauth
  {
    key: "firecrawl",
    name: "Firecrawl",
    description: "Извлекайте текст и данные с веб-страниц. Запросы расходуют кредиты Firecrawl.",
    url: "https://mcp.firecrawl.dev/v2/mcp-oauth",
    oauth: true,
  },
  // https://airtable.com/developers/agents/mcp/getting-started
  {
    key: "airtable",
    name: "Airtable",
    description: "Сравнивайте данные и обновляйте записи в выбранных базах.",
    url: "https://mcp.airtable.com/mcp",
    oauth: true,
  },
  // https://developer.clickup.com/docs/connect-an-ai-assistant-to-clickups-mcp-server
  {
    key: "clickup",
    name: "ClickUp",
    description: "Проверяйте сроки, назначайте исполнителей и обновляйте задачи команды.",
    url: "https://mcp.clickup.com/mcp",
    oauth: true,
  },
  // https://developers.miro.com/docs/miro-mcp-server-frequently-asked-questions
  {
    key: "miro",
    name: "Miro",
    description: "Собирайте идеи и схемы на досках выбранной команды.",
    url: "https://mcp.miro.com/",
    oauth: true,
  },
  // https://help.runwayml.com/hc/en-us/articles/51931843164691-Connecting-to-Runway-MCP
  {
    key: "runway",
    name: "Runway",
    description: "Создавайте изображения и видео за кредиты аккаунта Runway.",
    url: "https://mcp.runwayml.com/mcp",
    oauth: true,
  },
  // https://yandex.ru/dev/yandex-360/mcp/ru/mail
  {
    key: "y-mail",
    name: "Яндекс Почта",
    description: "Ищите письма и готовьте черновики ответов. Нужны подписка Яндекс 360 и токен.",
    url: "https://mcp.360.yandex.net/v1/mail/mcp",
    oauth: false,
  },
  // https://yandex.ru/dev/yandex-360/mcp/ru/disk
  {
    key: "y-disk",
    name: "Яндекс Диск",
    description: "Ищите файлы и папки. Нужны подписка Яндекс 360 и токен.",
    url: "https://mcp.360.yandex.net/v1/disk/mcp",
    oauth: false,
  },
  // https://yandex.ru/dev/yandex-360/mcp/ru/calendar
  {
    key: "y-calendar",
    name: "Яндекс Календарь",
    description: "Проверяйте расписание и планируйте встречи. Нужны подписка Яндекс 360 и токен.",
    url: "https://mcp.360.yandex.net/v1/calendar/mcp",
    oauth: false,
  },
  // https://yandex.ru/dev/yandex-360/mcp/ru/telemost
  {
    key: "y-meet",
    name: "Яндекс Телемост",
    description:
      "Создавайте видеовстречи и получайте ссылки на них. Нужны подписка Яндекс 360 и токен.",
    url: "https://mcp.360.yandex.net/v1/telemost/mcp",
    oauth: false,
  },
  // https://helpdesk.bitrix24.ru/open/code_26952788
  {
    key: "bitrix",
    name: "Битрикс24",
    description: "Задачи и сделки в CRM. Доступ зависит от тарифа и разрешения администратора.",
    url: "https://mcp.bitrix24.tech/mcp/",
    oauth: true,
  },
  // https://docs.tavily.com/documentation/mcp
  {
    key: "tavily",
    name: "Tavily",
    description: "Ищите источники в интернете и извлекайте содержимое страниц.",
    url: "https://mcp.tavily.com/mcp/",
    oauth: true,
  },
  // https://github.com/huggingface/hf-mcp-server
  {
    key: "hugging",
    name: "Hugging Face",
    description: "Поиск по открытым моделям и наборам данных без входа.",
    url: "https://huggingface.co/mcp",
    oauth: false,
  },
  // https://docs.granola.ai/help-center/sharing/integrations/mcp
  {
    key: "granola",
    name: "Granola",
    description: "Ищите заметки со встреч и возвращайтесь к договорённостям.",
    url: "https://mcp.granola.ai/mcp",
    oauth: true,
  },
  // https://docs.gitlab.com/user/model_context_protocol/mcp_server/
  {
    key: "gitlab",
    name: "GitLab",
    description: "Проекты и запросы на слияние на GitLab.com. В группе должен быть разрешён MCP.",
    url: "https://gitlab.com/api/v4/mcp",
    oauth: true,
  },
  // https://developer.monday.com/api-reference/docs/mcp-dynamic-connectors
  {
    key: "monday-com",
    name: "monday.com",
    description:
      "Работайте с задачами на досках. Для нового подключения может понадобиться одобрение администратора.",
    url: "https://mcp.monday.com/mcp",
    oauth: true,
  },
  // https://support.atlassian.com/atlassian-ai-gateway/docs/get-started-with-the-atlassian-remote-mcp-server/
  {
    key: "atlassian-rovo",
    name: "Atlassian Rovo",
    description: "Ищите задачи Jira и страницы Confluence. Запросы расходуют кредиты Rovo.",
    url: "https://mcp.atlassian.com/v2/mcp",
    oauth: true,
  },
  // https://docs.stripe.com/mcp
  {
    key: "stripe",
    name: "Stripe",
    description: "Анализируйте платежи и выручку. Для проверки выберите тестовую среду Stripe.",
    url: "https://mcp.stripe.com/",
    oauth: true,
  },
  // https://learn.microsoft.com/en-us/training/support/mcp
  {
    key: "ms",
    name: "Microsoft Learn",
    description: "Поиск и чтение открытой документации Microsoft.",
    url: "https://learn.microsoft.com/api/mcp",
    oauth: false,
  },
  // https://developers.openai.com/learn/docs-mcp
  {
    key: "openai-developers",
    name: "OpenAI Docs",
    description: "Находите примеры и справку по разработке с OpenAI без ключа API.",
    url: "https://developers.openai.com/mcp",
    oauth: false,
  },
  // https://developers.cloudflare.com/agents/model-context-protocol/cloudflare/servers-for-cloudflare/
  {
    key: "cloudflare",
    name: "Cloudflare",
    description:
      "Работайте с ресурсами через API Cloudflare. При входе выберите необходимые права.",
    url: "https://mcp.cloudflare.com/mcp",
    oauth: true,
  },
  // https://supabase.com/docs/guides/ai-tools/mcp
  {
    key: "supabase",
    name: "Supabase",
    description:
      "Доступ к базам данных организации, включая изменения. Используйте тестовую организацию.",
    url: "https://mcp.supabase.com/mcp",
    oauth: true,
  },
  // https://posthog.com/docs/model-context-protocol/codex
  {
    key: "posthog",
    name: "PostHog",
    description: "Сравнивайте события, воронки и метрики продукта.",
    url: "https://mcp.posthog.com/mcp",
    oauth: true,
  },
  // https://context7.com/docs/howto/oauth
  {
    key: "context7",
    name: "Context7",
    description: "Документация библиотек и примеры кода для разработчиков.",
    url: "https://mcp.context7.com/mcp/oauth",
    oauth: true,
  },
];
