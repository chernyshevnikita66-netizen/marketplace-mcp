# marketplace-mcp

MCP-серверы для маркетплейсов: ИИ-агент (Claude Code, Codex, Claude Desktop) ищет товары, смотрит цены по вариантам и пишет продавцам от твоего аккаунта.

| Папка | Площадка | Что умеет | Где крутится |
|---|---|---|---|
| [`aliexpress/`](aliexpress) | aliexpress.ru | поиск, все SKU с ценами и остатком, чаты с продавцами | локально |
| [`taobao/`](taobao) | taobao.com / tmall | поиск по тексту и по фото, сравнение, корзина, чат с продавцом (旺旺) | локально |
| [`dobropost/`](dobropost) | DobroPost (склад в Китае) | карточки входящих посылок + автосинхронизация заказов Таобао → DobroPost | локально |
| [`avito/`](avito) | avito.ru | поиск, карточки, визуальный подбор, мессенджер (чтение, ответы, рассылка с лимитами) | локально или на VPS по ssh |

Все три работают одинаково: настоящий Chrome под Playwright с постоянным профилем. Ты один раз входишь руками (логин, SMS, QR), дальше агент работает от твоей сессии. Пароли, ключи и куки в репозиторий не попадают: профили лежат в домашней папке.

## Быстрый старт

Нужно: Node.js 20+, Google Chrome, Claude Code (или Codex / Claude Desktop).

```bash
git clone https://github.com/chernyshevnikita66-netizen/marketplace-mcp.git
cd marketplace-mcp

# AliExpress
(cd aliexpress && npm install)
claude mcp add ali -s user -- node "$PWD/aliexpress/server.js"

# Taobao
(cd taobao && npm install)
claude mcp add taobao -s user -- node "$PWD/taobao/server.js"

# DobroPost
(cd dobropost && npm install)
claude mcp add dobropost -s user -- node "$PWD/dobropost/server.js"

# Avito (dist уже собран и содержит правки, пересобирать не нужно)
(cd avito && npm install)
claude mcp add avito -s user -- node "$PWD/avito/dist/mcp/server.js"
```

Перезапусти Claude Code и попроси агента войти:

- «залогинь али» → `ali_login`: окно Chrome, вводишь логин и SMS.
- «залогинь таобао» → `tb_login`: окно Chrome, сканируешь QR в приложении Taobao и жмёшь 确认登录.
- «залогинь авито» → `avito_login`: окно Chrome, входишь как обычно.

Проверка без агента: `node taobao/server.js cli tb_search '{"query":"кроссовки"}'`.

### Codex

`~/.codex/config.toml`:

```toml
[mcp_servers.taobao]
command = "node"
args = ["/полный/путь/marketplace-mcp/taobao/server.js"]
```

### Claude Desktop

`claude_desktop_config.json` → `"mcpServers": { "taobao": { "command": "node", "args": ["/полный/путь/marketplace-mcp/taobao/server.js"] } }`. То же для `ali` и `avito`.

## Сервер

Как держать всё на одном маленьком VPS (общий замок браузера, VNC для проверок входа, Groq с российского IP): [`deploy/README.md`](deploy/README.md).

## Правила, чтобы не забанили

- Капчи решает человек, агент их не трогает. Если инструмент вернул «капча», вызови `*_login` и пройди её в окне.
- В каждом сервере есть мягкий лимит страниц (30–40 за 10 минут). Не снимай его.
- Сообщения продавцам агент отправляет только после того, как ты подтвердил текст. На Авито новые чаты ограничены 25 в день, между ними пауза 60–180 секунд, похожие тексты блокируются.
- Авито с зарубежного IP сразу даёт капчу: нужен российский IP (VPS + `AVITO_SOCKS`, см. [`avito/README.md`](avito/README.md)).
- Не запускай один и тот же MCP одновременно из двух агентов: у них общий профиль, начнутся конфликты кук.

## Как добавить свой MCP

1. Создай папку с понятным именем (`ozon/`, `wildberries/`, `goofish/`).
2. Положи туда `server.js` / `package.json` и `README.md` по образцу [`taobao/`](taobao): что умеет, как войти, какие env-переменные, известные грабли.
3. Проверь, что в коде и доках нет своих IP, ключей, токенов, ников и почты: `git grep -nE "[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+|sk-|token|@gmail"`.
4. Добавь строку в таблицу выше и открой PR.

Шаблон нового сервера: возьми `taobao/server.js`. В нём уже есть профиль, таймер простоя, лимит страниц, ретраи навигации, перехват ответов внутренних API и `cli`-режим для проверки.
