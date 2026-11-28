-- Persistent OTP codes for phone auth (service_role only).

CREATE TABLE IF NOT EXISTS public.auth_otp_codes (
  phone text PRIMARY KEY,
  code_hash text NOT NULL,
  expires_at timestamptz NOT NULL,
  attempts integer NOT NULL DEFAULT 0,
  max_attempts integer NOT NULL DEFAULT 5,
  last_sent_at timestamptz NOT NULL DEFAULT now(),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS auth_otp_codes_expires_at_idx
  ON public.auth_otp_codes (expires_at);

CREATE TABLE IF NOT EXISTS public.auth_otp_rate_limits (
  bucket text PRIMARY KEY,
  count integer NOT NULL DEFAULT 0,
  window_started_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE public.auth_otp_codes ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.auth_otp_rate_limits ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE public.auth_otp_codes FROM PUBLIC, anon, authenticated;
REVOKE ALL ON TABLE public.auth_otp_rate_limits FROM PUBLIC, anon, authenticated;
GRANT ALL ON TABLE public.auth_otp_codes TO service_role;
GRANT ALL ON TABLE public.auth_otp_rate_limits TO service_role;

-- Upsert OTP without resetting attempt counter (prevents attempt-limit bypass via resend).
CREATE OR REPLACE FUNCTION public.upsert_auth_otp(
  p_phone text,
  p_code_hash text,
  p_expires_at timestamptz,
  p_max_attempts integer DEFAULT 5
)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  INSERT INTO public.auth_otp_codes AS t (
    phone, code_hash, expires_at, attempts, max_attempts, last_sent_at, created_at, updated_at
  ) VALUES (
    p_phone, p_code_hash, p_expires_at, 0, p_max_attempts, now(), now(), now()
  )
  ON CONFLICT (phone) DO UPDATE SET
    code_hash = EXCLUDED.code_hash,
    expires_at = EXCLUDED.expires_at,
    max_attempts = EXCLUDED.max_attempts,
    last_sent_at = now(),
    updated_at = now(),
    -- Keep attempts: resend must not reset brute-force counter.
    attempts = t.attempts;
END;
$$;

-- Atomic one-time consume + attempt bump on mismatch.
CREATE OR REPLACE FUNCTION public.consume_auth_otp(
  p_phone text,
  p_code_hash text,
  p_now timestamptz DEFAULT now()
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  row_rec public.auth_otp_codes%ROWTYPE;
  deleted integer;
BEGIN
  SELECT * INTO row_rec FROM public.auth_otp_codes WHERE phone = p_phone FOR UPDATE;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('ok', false, 'error', 'Код не найден. Запросите новый.');
  END IF;

  IF row_rec.expires_at <= p_now THEN
    DELETE FROM public.auth_otp_codes WHERE phone = p_phone;
    RETURN jsonb_build_object('ok', false, 'error', 'Код истёк. Запросите новый.');
  END IF;

  IF row_rec.attempts >= row_rec.max_attempts THEN
    RETURN jsonb_build_object('ok', false, 'error', 'Слишком много попыток. Запросите новый код.');
  END IF;

  IF row_rec.code_hash IS DISTINCT FROM p_code_hash THEN
    UPDATE public.auth_otp_codes
    SET attempts = attempts + 1, updated_at = now()
    WHERE phone = p_phone;
    RETURN jsonb_build_object('ok', false, 'error', 'Неверный код');
  END IF;

  DELETE FROM public.auth_otp_codes
  WHERE phone = p_phone
    AND code_hash = p_code_hash
    AND expires_at > p_now
    AND attempts < max_attempts;
  GET DIAGNOSTICS deleted = ROW_COUNT;

  IF deleted > 0 THEN
    RETURN jsonb_build_object('ok', true);
  END IF;

  RETURN jsonb_build_object('ok', false, 'error', 'Код уже использован или недействителен');
END;
$$;

CREATE OR REPLACE FUNCTION public.check_auth_otp_rate(
  p_bucket text,
  p_max integer,
  p_window_seconds integer DEFAULT 3600
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  rec public.auth_otp_rate_limits%ROWTYPE;
  now_ts timestamptz := now();
BEGIN
  SELECT * INTO rec FROM public.auth_otp_rate_limits WHERE bucket = p_bucket FOR UPDATE;
  IF NOT FOUND THEN
    INSERT INTO public.auth_otp_rate_limits(bucket, count, window_started_at, updated_at)
    VALUES (p_bucket, 1, now_ts, now_ts);
    RETURN jsonb_build_object('ok', true, 'count', 1);
  END IF;

  IF rec.window_started_at + make_interval(secs => p_window_seconds) <= now_ts THEN
    UPDATE public.auth_otp_rate_limits
    SET count = 1, window_started_at = now_ts, updated_at = now_ts
    WHERE bucket = p_bucket;
    RETURN jsonb_build_object('ok', true, 'count', 1);
  END IF;

  IF rec.count >= p_max THEN
    RETURN jsonb_build_object(
      'ok', false,
      'error', 'rate_limited',
      'retry_after_sec', GREATEST(
        1,
        EXTRACT(EPOCH FROM (rec.window_started_at + make_interval(secs => p_window_seconds) - now_ts))::integer
      )
    );
  END IF;

  UPDATE public.auth_otp_rate_limits
  SET count = count + 1, updated_at = now_ts
  WHERE bucket = p_bucket
  RETURNING count INTO rec.count;

  RETURN jsonb_build_object('ok', true, 'count', rec.count);
END;
$$;

CREATE OR REPLACE FUNCTION public.cleanup_expired_auth_otp(
  p_now timestamptz DEFAULT now()
)
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  deleted integer;
BEGIN
  DELETE FROM public.auth_otp_codes WHERE expires_at <= p_now;
  GET DIAGNOSTICS deleted = ROW_COUNT;
  RETURN deleted;
END;
$$;

REVOKE ALL ON FUNCTION public.upsert_auth_otp(text, text, timestamptz, integer) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.consume_auth_otp(text, text, timestamptz) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.check_auth_otp_rate(text, integer, integer) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.cleanup_expired_auth_otp(timestamptz) FROM PUBLIC, anon, authenticated;

GRANT EXECUTE ON FUNCTION public.upsert_auth_otp(text, text, timestamptz, integer) TO service_role;
GRANT EXECUTE ON FUNCTION public.consume_auth_otp(text, text, timestamptz) TO service_role;
GRANT EXECUTE ON FUNCTION public.check_auth_otp_rate(text, integer, integer) TO service_role;
GRANT EXECUTE ON FUNCTION public.cleanup_expired_auth_otp(timestamptz) TO service_role;
