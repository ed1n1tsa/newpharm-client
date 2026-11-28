-- Add 1C external id on warehouses for strict stock matching.
-- DO NOT apply to Production from the agent — review and apply manually.

ALTER TABLE public.warehouses
  ADD COLUMN IF NOT EXISTS external_id_1c text;

CREATE UNIQUE INDEX IF NOT EXISTS warehouses_external_id_1c_uidx
  ON public.warehouses (external_id_1c)
  WHERE external_id_1c IS NOT NULL;

COMMENT ON COLUMN public.warehouses.external_id_1c IS '1C warehouse Id for catalog sync matching';
