-- Persistent OTP store for Mobizon SMS auth.
-- DO NOT apply to Production from the agent — review and apply manually.

CREATE TABLE IF NOT EXISTS public.auth_otp_codes (
  phone text PRIMARY KEY,
  code_hash text NOT NULL,
  expires_at timestamptz NOT NULL,
  attempts int NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now(),
  consumed_at timestamptz NULL
);

CREATE INDEX IF NOT EXISTS auth_otp_codes_expires_idx
  ON public.auth_otp_codes (expires_at);

ALTER TABLE public.auth_otp_codes ENABLE ROW LEVEL SECURITY;

-- No anon/authenticated policies: service_role only (bypass RLS).
REVOKE ALL ON public.auth_otp_codes FROM anon, authenticated;
GRANT ALL ON public.auth_otp_codes TO service_role;

CREATE OR REPLACE FUNCTION public.consume_auth_otp(
  p_phone text,
  p_code_hash text,
  p_max_attempts int DEFAULT 5
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  r public.auth_otp_codes%ROWTYPE;
BEGIN
  SELECT * INTO r FROM public.auth_otp_codes WHERE phone = p_phone FOR UPDATE;
  IF NOT FOUND OR r.consumed_at IS NOT NULL THEN
    RETURN jsonb_build_object('ok', false, 'error', 'Код не найден. Запросите новый.');
  END IF;
  IF now() > r.expires_at THEN
    DELETE FROM public.auth_otp_codes WHERE phone = p_phone;
    RETURN jsonb_build_object('ok', false, 'error', 'Код истёк. Запросите новый.');
  END IF;
  IF r.attempts >= p_max_attempts THEN
    DELETE FROM public.auth_otp_codes WHERE phone = p_phone;
    RETURN jsonb_build_object('ok', false, 'error', 'Слишком много попыток. Запросите новый код.');
  END IF;
  IF r.code_hash IS DISTINCT FROM p_code_hash THEN
    UPDATE public.auth_otp_codes SET attempts = attempts + 1 WHERE phone = p_phone;
    RETURN jsonb_build_object('ok', false, 'error', 'Неверный код');
  END IF;
  UPDATE public.auth_otp_codes
    SET consumed_at = now(), attempts = attempts + 1
    WHERE phone = p_phone AND consumed_at IS NULL;
  RETURN jsonb_build_object('ok', true);
END;
$$;

REVOKE ALL ON FUNCTION public.consume_auth_otp(text, text, int) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.consume_auth_otp(text, text, int) FROM anon, authenticated;
GRANT EXECUTE ON FUNCTION public.consume_auth_otp(text, text, int) TO service_role;
