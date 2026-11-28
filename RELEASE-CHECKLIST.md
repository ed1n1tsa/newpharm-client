# NewPharm release checklist

Локальная проверка этой ветки не заменяет применение на hosted Supabase. Этот файл описывает порядок, который оператор выполняет сам. Агент не применяет его к Production.

`ONEC_SYNC_ENABLED` остаётся `0`. Запись в 1С и реальная отправка заказов не включаются до отдельного согласования.

## 1. Перед применением

- Снять снимок базы Production (схема и данные) и проверить, что его можно восстановить.
- Применять только к тому проекту Supabase, который указан в согласованных переменных. Не использовать локальный порт `54322` и не трогать другие локальные Postgres.
- Просмотреть diff: нет `.env.local`, ключей, дампов с клиентами и одноразовых файлов.
- На локальной копии исходной схемы уже проверены миграции `02`–`05`, затем `06`. Повторять это на Production не нужно.

## 2. Порядок миграций

В одной сессии SQL editor, каждая миграция — отдельная транзакция. Останавливаться на первой ошибке.

1. `supabase/migrations/20261128_02_auth_otp_codes.sql`
2. `supabase/migrations/20261128_03_apply_onec_catalog_plan.sql`
3. `supabase/migrations/20261128_04_claim_order_1c.sql`
4. `supabase/migrations/20261128_05_rls_grants_storage.sql`
5. `supabase/migrations/20261128_06_checkout_order.sql`
6. `supabase/migrations/20261128_07_partial_catalog_conflicts.sql` — частичная запись каталога. Конфликт цены одного SKU не останавливает план. Массовая деактивация и обнуление остатков отклоняются функцией до любой записи, даже если выгрузка полная. Включать их отдельным флагом нельзя, пока бизнес-правило не согласовано.

После `05` перезагрузить кэш PostgREST (`NOTIFY pgrst, 'reload schema'`), если новые RPC не видны API.

## 3. Storage-политики и владелец `storage.objects`

На hosted Supabase таблица `storage.objects` принадлежит `supabase_storage_admin`. Роль SQL editor — `postgres`, и на hosted она суперпользователь: миграция `05` сама выполняет `SET LOCAL ROLE` на владельца и применяет политики.

Локальный `postgres` Supabase CLI не суперпользователь и не член роли владельца. Тогда `05` поднимает ошибку, пока старые политики записи ещё есть, и только пишет NOTICE, если они уже сняты. Ошибку нельзя пропускать.

Перед применением:

```sql
SELECT current_user,
       r.rolsuper,
       pg_get_userbyid(c.relowner) AS objects_owner
FROM pg_class c
JOIN pg_namespace n ON n.oid = c.relnamespace
JOIN pg_roles r ON r.rolname = current_user
WHERE n.nspname = 'storage' AND c.relname = 'objects';
```

- Если `rolsuper` истинно или `current_user` совпадает с `objects_owner`, достаточно прогнать миграцию `05`.
- Если запрос показывает владельца, а миграция завершается текстом `storage.objects is owned by ...`, остановиться. Повторить блок Storage из `05` в сессии, которая может `SET ROLE` на этого владельца (hosted SQL editor). Не выполнять блок от непривилегированного `postgres` и не считать NOTICE успехом, пока политики ниже не проверены.

После применения должны исчезнуть политики записи:

- `Allow anyone to read 1ffihep_1`
- `Allow anyone to read 1ffihep_2`
- `Allow anyone to read 1ffihep_3`
- `products_policy 1ifhysk_1`
- `products_policy 1ifhysk_2`
- `products_policy 1ifhysk_3`

Должны остаться публичное чтение `products_images_public_read` и запись сотрудника `products_images_staff_write`. SELECT-политики `1ffihep_0` и `1ifhysk_0` не удаляются.

Проверка без service role: JWT `anon` и JWT клиента не могут `INSERT` в `storage.objects`. JWT директора может записать объект в bucket `products`.

## 4. Переменные окружения

Обязательны на runtime. Значения не хранить в репозитории.

| Переменная | Назначение |
|---|---|
| `NEXT_PUBLIC_SUPABASE_URL` | URL проекта Supabase |
| `NEXT_PUBLIC_SUPABASE_ANON_KEY` | Ключ браузера |
| `SUPABASE_SERVICE_ROLE` | Сервер: OTP, заказ, CMS-файлы |
| `OTP_PEPPER` | Хеш OTP. Без него отправка кода падает |
| `CMS_ADMIN_USER` | Логин `/admin/homepage` |
| `CMS_ADMIN_PASSWORD` | Пароль CMS |
| `CMS_SESSION_SECRET` | Подпись cookie `np_cms_admin` |
| `MOBIZON_API_KEY` | Реальные SMS. Пустой ключ даёт 503 и не вызывает Mobizon |
| `MOBIZON_FROM` | Подпись отправителя, если нужна тарифу |

Должны остаться выключенными до отдельного согласования:

| Переменная | Значение |
|---|---|
| `ONEC_SYNC_ENABLED` | `0` |
| `ONEC_ALLOW_REAL_PUSH` | не задавать |
| `ONEC_BASE_URL` | пусто, пока синхронизация не согласована |
| `ONEC_MOCK` | `0` на hosted |
| `ONEC_PUSH_MOCK` | `0` на hosted |
| `MOBIZON_MOCK` | `0` или отсутствует. При `NODE_ENV=production` и при `VERCEL_ENV=production` флаг игнорируется |
| `OTP_ALLOW_MEMORY` | `0`. В production память для OTP запрещена |
| `OPENAI_API_KEY` | пусто, пока маршрут не нужен |

Для будущей синхронизации, без включения записи: `ONE_C_SECRET`, `CRON_SECRET`, `ONEC_EXPECTED_MIN_UNIQUE=4600`, `ONEC_COMPLETENESS_RATIO=0.9`.

## 5. Проверки после релиза

- Каталог и поиск открываются без сессии и не показывают неактивные товары.
- Гость кладёт товар в корзину. Оформление требует телефон. Повтор того же `idempotency_key` не создаёт второй заказ.
- В строке заказа цена равна `products.price`, даже если клиент передал другую цену. Количество `0` и дробное отклоняются. Количество больше остатка аптеки возвращает 409 и не оставляет шапку заказа.
- Директор, вошедший в Supabase и в CMS, видит заказы на `/admin/orders` и товары на `/admin/products`. Ответ HTTP 200 без JWT сотрудника не считается проверкой: RLS тогда отдаёт пустой список.
- Клиент не меняет `profiles.role` и `orders.payment_status`.
- `POST /api/auth/phone/send` без ключа Mobizon возвращает 503 и не обращается к `api.mobizon.kz`.
- `POST` синхронизации каталога при `ONEC_SYNC_ENABLED=0` не меняет товары. Dry-run допустим.
- Аноним не записывает файл в Storage.

## 6. Откат

1. Вернуть приложение на коммит, который был в Production до этого релиза. Не откатывать код, оставив новую колонку несовместимой с предыдущим API, и наоборот: `06` и новый `POST /api/orders/create` выкладываются вместе.
2. Базу вернуть из снимка, снятого в шаге 1. Это предпочтительный откат RLS и функций.
3. Если снимка нет, вручную и только после остановки трафика:
   - `DROP FUNCTION public.create_checkout_order(uuid, jsonb, uuid, text, text, text, text, uuid, text);`
   - `ALTER TABLE public.orders DROP COLUMN IF EXISTS checkout_idempotency_key;`
   - вернуть прежнее тело `copy_cart_to_order_items` из снимка схемы;
   - `DROP TABLE public.auth_otp_codes, public.auth_otp_rate_limits CASCADE;`
   - снять новые политики и `DISABLE ROW LEVEL SECURITY` только на таблицах, которые этот релиз включил, затем вернуть прежние политики из снимка.
4. Storage-политики возвращаются из снимка тем же владельцем `storage.objects`. Не восстанавливать анонимную запись в bucket, если откат касается только приложения.
5. После отката снова проверить `ONEC_SYNC_ENABLED=0` и отсутствие `MOBIZON_MOCK` на hosted.

## 7. Что этим релизом не включается

- Реальная синхронизация каталога и отправка заказов в 1С.
- Переход на Next.js 16. Текущий `npm audit` для production-дерева указывает на `postcss` через `next`, а доступное исправление — мажорный Next.js 16. Это не применяется без отдельного согласования.
- Онлайн-оплата. Её в этом изменении нет.
