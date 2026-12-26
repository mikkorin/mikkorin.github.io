# Текстовые трансляции КХЛ

Статическая версия Mini App «Текстовые трансляции КХЛ»: выбор матча КХЛ и
текстовая трансляция с [liveresult.ru](https://www.liveresult.ru/).

Сайт: <https://mikkorin.github.io/>

## Как это устроено

GitHub Pages умеет только отдавать статику, а liveresult.ru не отдаёт
CORS-заголовки — браузер не может забрать данные напрямую. Поэтому данные
заранее собираются на сервере:

1. `scripts/fetch-data.mjs` ходит на liveresult.ru, разбирает список матчей
   КХЛ за вчера, сегодня и завтра, счёт, статусы и текстовые трансляции
   ближайших матчей (сначала расширенная трансляция — репортаж комментатора
   с заголовками периодов, а если её нет — короткий список событий). В
   снимке источник помечается полями `broadcastSource`, `broadcastUrl` и
   `broadcastExtended`.
2. Результат складывается в `public/data/snapshot.json`.
3. `site/` копируется в `public/`, и GitHub Actions публикует `public/` на Pages.

Снимок обновляется по расписанию — раз в 15 минут (GitHub запускает cron с
задержкой, так что фактически данные обновляются примерно раз в 15–30 минут;
при смене сектора трансляции это особенно заметно).

Кнопка «Обновить» и автообновление в браузере перечитывают `snapshot.json` с
обходом кэша CDN (`?t=<время>`) — то есть они подхватывают новый снимок, как
только он появился.

### Почему liveresult.ru

С декабря 2026 года championat.com отдаёт серверным запросам заглушку «Вход
через SberID»: в браузере сайт открывается, а сборщик снимка, функция и
Worker получить страницу не могут. Комментариев championat.com в сервисе
тоже больше нет — их API требует идентификатор матча с championat.com, а
сопоставить его с liveresult.ru невозможно.

## Живой режим (бэкенд)

Клиент сначала пробует живой API (Yandex Cloud Functions, затем Cloudflare
Worker) и только потом откатывается на снимок. Адреса задаются в
`site/index.html` блоком `<script data-api-config>`.

Если сайт переехать за свой Node-бэкенд, клиент умеет работать с ним без
правок разметки: достаточно задать `window.API_BASE` перед подключением
`assets/app.js`.

```html
<script>window.API_BASE = 'https://example.com';</script>
<script src="assets/app.js" defer></script>
```

Ожидаются те же маршруты, что у Mini App:

| Маршрут              | Ответ                                                                |
| -------------------- | -------------------------------------------------------------------- |
| `GET /api/matches`   | `{ matches: [...], today, updatedAt }`                                |
| `GET /api/match/:id` | `{ match: { status, score, url, broadcast, preview }, updatedAt }`     |
| `GET /api/feed[/:id]`| `{ matches, today, match, updatedAt }` — список и матч одним запросом |

## Локальный запуск

```bash
npm install
npm run build     # соберёт снимок и скопирует site/ в public/
npm run serve     # локальный статический сервер на public/
```

## Синхронизация с Mini App

`scripts/championat.mjs` — копия парсера из Mini App
(`miniapps/championat-news/miniapp/node/championat.mjs`). При изменении правил
разбора страниц liveresult.ru правки нужно переносить в оба места (и в
`championat-live/function/championat.mjs` с `championat-live/src/championat.js`,
где HTTP-слой переписан на глобальный `fetch`).

## Источники данных

- Список матчей КХЛ: `https://www.liveresult.ru/hockey/matches?date=ГГГГ-ММ-ДД`
  (КХЛ — турнир `34014`)
- Страница матча с трансляцией: `https://www.liveresult.ru/hockey/matches/match<id>_<команды>-online`

## Структура

```
site/            — исходники сайта (index.html, assets/)
scripts/         — сборщик снимка данных и парсер liveresult.ru
public/          — результат сборки (в репозиторий не коммитится)
.github/workflows/pages.yml — сборка и деплой на GitHub Pages
```
