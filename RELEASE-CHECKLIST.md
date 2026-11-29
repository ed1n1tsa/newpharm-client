# NewPharm release checklist

Локальная проверка этой ветки не заменяет применение на hosted Supabase. Этот файл описывает порядок, который оператор выполняет сам. Агент не применяет его к Production.

`ONEC_SYNC_ENABLED` остаётся `0`. `ONEC_AUTO_DRY_RUN`, `ONEC_AUTO_WRITE` и `ONEC_ALLOW_REAL_PUSH` не включать в этом релизе.

## 1. Перед применением

- Снять снимок базы Production (схема и данные) и проверить, что его можно восстановить.
- Применять только к согласованному проекту Supabase. Не использовать локальный порт `54322`.
- Просмотреть diff релиза: нет `.env.local`, ключей, дампов с клиентами и одноразовых файлов.

## 2. Фактическое состояние Production (на момент подготовки)

Уже применены: `02`, `03`, `04`, `07`, `08`.
Ещё нет: public-часть `05`, `06`.

Storage: шесть опасных политик записи сняты через Dashboard. Остались SELECT-политики. Bucket’ы публичные; запись картинок из клиентской админки в этом релизе не требуется.

Hosted SQL Editor: `current_user = postgres`, `rolsuper = false`, владелец `storage.objects` = `supabase_storage_admin`, членства нет. `SET ROLE supabase_storage_admin` недоступен. Полный файл `20261128_05_rls_grants_storage.sql` на этом хосте **не** запускать.

## 3. Порядок миграций (общий)

1. `20261128_02_auth_otp_codes.sql`
2. `20261128_03_apply_onec_catalog_plan.sql`
3. `20261128_04_claim_order_1c.sql`
4. **Production:** `20261128_05_public_rls_grants.sql` (после очистки Storage в Dashboard).
   **Локально / если сессия — владелец storage.objects:** можно `20261128_05_rls_grants_storage.sql`.
5. `20261128_06_checkout_order.sql` — только вместе с новым приложением
6. `20261128_07_partial_catalog_conflicts.sql`
7. `20261128_08_sync_lease_and_journal.sql`

После public-`05` и после `06`: `NOTIFY pgrst, 'reload schema';` если RPC не видны API.

## 4. Storage

SQL Editor на hosted **не** меняет политики `storage.objects`.

1. Dashboard → Storage → Policies: убедиться, что отсутствуют
   `Allow anyone to read 1ffihep_1|2|3`, `products_policy 1ifhysk_1|2|3`.
2. SELECT-политики (`1ffihep_0`, `1ifhysk_0` и т.п.) можно оставить.
3. Запись staff через `products_images_staff_write` в этом релизе не обязательна (bucket’ы публичные, админ-аплоад не требуется).
4. Затем SQL Editor: `20261128_05_public_rls_grants.sql`. Файл в начале проверяет отсутствие шести опасных политик и падает, если они ещё есть.

Проверка:

```sql
SELECT policyname, cmd, roles
FROM pg_policies
WHERE schemaname = 'storage' AND tablename = 'objects'
ORDER BY policyname;
```

JWT anon не должен иметь INSERT в `storage.objects`.

## 5. Точный cutover (старое приложение → 05/06 → новая версия)

Совместимость:

| Шаг | Совместим со старым сайтом? |
|---|---|
| Public `05` (RLS/grants, legacy brands/prices/stocks) | Да |
| Уже применённые `07`/`08` | Да (sync выключен) |
| `06` + новый `POST /api/orders/create` | Нет — только вместе |

Порядок:

1. Снимок БД.
2. Подтвердить Storage (раздел 4).
3. Применить `supabase/migrations/20261128_05_public_rls_grants.sql`. Старый сайт продолжает работать; anon теряет опасные ALL-grants на `brands` / `product_variants` / `prices` / `stocks` / `product_stocks`.
4. `NOTIFY pgrst, 'reload schema';`
5. Выложить новую версию приложения (`ONEC_SYNC_ENABLED=0`, без real push).
6. Сразу в том же окне применить `20261128_06_checkout_order.sql` и снова `NOTIFY pgrst, 'reload schema';`
   Либо сначала `06`, затем деплой — без окна, где новый checkout бьётся в БД без RPC.
7. Не включать sync/push/SMS-mock.

Откат:

1. Вернуть приложение на прежний Production-коммит.
2. Предпочтительно: восстановить БД из снимка.
3. Без снимка, после остановки трафика:
   `DROP FUNCTION public.create_checkout_order(uuid, jsonb, uuid, text, text, text, text, uuid, text);`
   `ALTER TABLE public.orders DROP COLUMN IF EXISTS checkout_idempotency_key;`
   вернуть `copy_cart_to_order_items` из снимка; RLS — из снимка.
   Не возвращать anon-write в Storage.
4. Снова проверить `ONEC_SYNC_ENABLED=0`.

## 6. Переменные окружения

Обязательны: `NEXT_PUBLIC_SUPABASE_URL`, `NEXT_PUBLIC_SUPABASE_ANON_KEY`, `SUPABASE_SERVICE_ROLE`, `OTP_PEPPER`, `CMS_ADMIN_USER`, `CMS_ADMIN_PASSWORD`, `CMS_SESSION_SECRET`, `MOBIZON_API_KEY`, `MOBIZON_FROM`.

Выключены: `ONEC_SYNC_ENABLED=0`, `ONEC_AUTO_DRY_RUN=0`, `ONEC_AUTO_WRITE=0`, `ONEC_ALLOW_REAL_PUSH` не задавать, `ONEC_BASE_URL` пусто, `ONEC_MOCK=0`, `ONEC_PUSH_MOCK=0`, `MOBIZON_MOCK` отсутствует, `OTP_ALLOW_MEMORY=0`, `OPENAI_API_KEY` пусто.

Для будущей синхронизации без записи: `ONE_C_SECRET`, `CRON_SECRET`, `ONEC_EXPECTED_MIN_UNIQUE=4600`, `ONEC_COMPLETENESS_RATIO=0.9`.

## 7. Проверки после релиза

- Каталог без сессии; неактивные товары скрыты.
- Checkout: цена с сервера; `qty` 0 / дробное / >999 / переполнение — 400; нехватка остатка — 409 без шапки заказа; повтор `idempotency_key` не дублирует заказ; `delivery_type` NULL — 400.
- Anon не INSERT/UPDATE/DELETE в `brands`, `prices`, `stocks`, `product_variants`, `product_stocks`.
- Staff (JWT директора) может обновлять `products` в админке.
- OTP без Mobizon → 503. Sync write при флаге 0 заблокирован.

## 8. Автоматическое расписание каталога

Живой GET ~78 с; Hobby — cron раз в сутки и лимит ~60 с. Надёжный вариант: внешний `scripts/run-catalog-auto.mjs` каждые 10 минут при `ONEC_AUTO_DRY_RUN=1`. Пока флаг 0 — скрипт и `/api/1c/sync-catalog/auto` к 1С не ходят.

## 9. Что этим релизом не включается

- Реальная синхронизация каталога и отправка заказов в 1С.
- Next.js 16 / онлайн-оплата / резервирование остатков при checkout.
