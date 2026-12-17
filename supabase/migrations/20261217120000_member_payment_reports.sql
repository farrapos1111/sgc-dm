-- Pagamentos informados pelo membro no link público (Área do membro).
-- O membro seleciona mensalidades/cobranças em aberto, informa o valor e,
-- opcionalmente, anexa um comprovante. O pacote vira um aviso na tela inicial
-- da comissão de Finanças + Tesouraria até alguém confirmar ou recusar.
-- Confirmar dá baixa automática nos itens selecionados (mensalidade → pago com
-- lançamento no caixa; cobrança → pagamento do saldo em aberto).

CREATE TABLE IF NOT EXISTS public.member_payment_reports (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  chapter_id uuid NOT NULL REFERENCES public.chapters(id) ON DELETE CASCADE,
  member_id uuid NOT NULL REFERENCES public.members(id) ON DELETE CASCADE,
  amount numeric(12,2) NOT NULL CHECK (amount > 0),
  -- [{type:'due'|'charge', id, label, amount}]
  items jsonb NOT NULL,
  note text,
  receipt_path text,
  status text NOT NULL DEFAULT 'pendente'
    CHECK (status IN ('pendente', 'confirmado', 'recusado')),
  review_note text,
  reviewed_by uuid,
  reviewed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS member_payment_reports_pending_idx
  ON public.member_payment_reports (chapter_id, created_at DESC)
  WHERE status = 'pendente';

ALTER TABLE public.member_payment_reports ENABLE ROW LEVEL SECURITY;

CREATE OR REPLACE FUNCTION public.can_view_payment_reports(_chapter_id uuid)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT auth.uid() IS NOT NULL AND (
    public.has_permission(_chapter_id, 'tesouraria')
    OR public.is_commission_member(_chapter_id, 'financas')
  );
$$;
REVOKE ALL ON FUNCTION public.can_view_payment_reports(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.can_view_payment_reports(uuid) TO authenticated;

DROP POLICY IF EXISTS member_payment_reports_select ON public.member_payment_reports;
CREATE POLICY member_payment_reports_select ON public.member_payment_reports
  FOR SELECT TO authenticated
  USING (public.can_view_payment_reports(chapter_id));
-- Sem INSERT/UPDATE/DELETE diretos: só via RPCs abaixo.

-- Bucket privado dos comprovantes: {chapter_id}/{report_id}.{ext}
INSERT INTO storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
VALUES (
  'payment-receipts',
  'payment-receipts',
  false,
  5242880,
  ARRAY['image/jpeg', 'image/png', 'image/webp', 'image/heic', 'image/heif', 'application/pdf']
)
ON CONFLICT (id) DO UPDATE SET
  public = EXCLUDED.public,
  file_size_limit = EXCLUDED.file_size_limit,
  allowed_mime_types = EXCLUDED.allowed_mime_types;

DROP POLICY IF EXISTS payment_receipts_select ON storage.objects;
CREATE POLICY payment_receipts_select ON storage.objects
  FOR SELECT TO authenticated
  USING (
    bucket_id = 'payment-receipts'
    AND public.can_view_payment_reports(((storage.foldername(name))[1])::uuid)
  );

-- ---------------------------------------------------------------------------
-- submit_public_payment_report: chamado pelo servidor com a chave pública.
-- Valida token + ID DeMolay + nascimento (mesmas regras do portal) e confere
-- que cada item é do membro e está em aberto. Valores dos itens vêm do banco.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.submit_public_payment_report(
  _token text,
  _demolay_id text,
  _birth_date date,
  _amount numeric,
  _items jsonb,
  _note text DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_chapter public.chapters%ROWTYPE;
  v_member public.members%ROWTYPE;
  v_default numeric;
  v_item jsonb;
  v_out jsonb := '[]'::jsonb;
  v_due public.member_dues%ROWTYPE;
  v_charge public.member_charges%ROWTYPE;
  v_paid numeric;
  v_seen text[] := ARRAY[]::text[];
  v_pending int;
  v_id uuid;
  v_months text[] := ARRAY['Jan','Fev','Mar','Abr','Mai','Jun','Jul','Ago','Set','Out','Nov','Dez'];
BEGIN
  v_chapter := public.resolve_lobby_chapter_by_token(_token);

  SELECT * INTO v_member
  FROM public.members
  WHERE chapter_id = v_chapter.id
    AND public.normalize_demolay_id(demolay_id) = public.normalize_demolay_id(nullif(trim(coalesce(_demolay_id, '')), ''))
  LIMIT 1;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Membro não encontrado neste capítulo' USING ERRCODE = 'P0002';
  END IF;
  IF v_member.birth_date IS NOT NULL
     AND (_birth_date IS NULL OR _birth_date <> v_member.birth_date) THEN
    RAISE EXCEPTION 'Membro não encontrado neste capítulo' USING ERRCODE = 'P0002';
  END IF;

  IF _amount IS NULL OR _amount <= 0 OR _amount > 100000 THEN
    RAISE EXCEPTION 'Informe o valor pago' USING ERRCODE = '22023';
  END IF;
  IF _items IS NULL OR jsonb_typeof(_items) <> 'array'
     OR jsonb_array_length(_items) = 0 OR jsonb_array_length(_items) > 60 THEN
    RAISE EXCEPTION 'Selecione ao menos um item' USING ERRCODE = '22023';
  END IF;

  SELECT count(*) INTO v_pending
  FROM public.member_payment_reports
  WHERE member_id = v_member.id AND status = 'pendente';
  IF v_pending >= 5 THEN
    RAISE EXCEPTION 'Você já tem pagamentos aguardando conferência. Aguarde a tesouraria.'
      USING ERRCODE = '22023';
  END IF;

  v_default := coalesce(
    nullif(v_chapter.settings->>'default_dues_amount', '')::numeric, 50
  );

  FOR v_item IN SELECT * FROM jsonb_array_elements(_items) LOOP
    IF (v_item->>'type') || ':' || (v_item->>'id') = ANY(v_seen) THEN
      CONTINUE;
    END IF;
    v_seen := v_seen || ((v_item->>'type') || ':' || (v_item->>'id'));

    IF v_item->>'type' = 'due' THEN
      SELECT * INTO v_due FROM public.member_dues
       WHERE id = (v_item->>'id')::uuid
         AND chapter_id = v_chapter.id AND member_id = v_member.id;
      IF NOT FOUND OR v_due.status <> 'em_aberto' THEN
        RAISE EXCEPTION 'Uma das mensalidades selecionadas não está mais em aberto'
          USING ERRCODE = '22023';
      END IF;
      v_out := v_out || jsonb_build_object(
        'type', 'due', 'id', v_due.id,
        'label', 'Mensalidade ' || v_months[v_due.competence_month] || '/' || v_due.competence_year,
        'year', v_due.competence_year, 'month', v_due.competence_month,
        'amount', v_default
      );
    ELSIF v_item->>'type' = 'charge' THEN
      SELECT * INTO v_charge FROM public.member_charges
       WHERE id = (v_item->>'id')::uuid
         AND chapter_id = v_chapter.id AND member_id = v_member.id
         AND deleted_at IS NULL;
      IF NOT FOUND OR v_charge.status IN ('pago', 'isento') THEN
        RAISE EXCEPTION 'Uma das cobranças selecionadas não está mais em aberto'
          USING ERRCODE = '22023';
      END IF;
      SELECT coalesce(sum(amount), 0) INTO v_paid
        FROM public.member_charge_payments
       WHERE charge_id = v_charge.id AND deleted_at IS NULL;
      IF v_charge.amount - v_paid <= 0 THEN
        RAISE EXCEPTION 'Uma das cobranças selecionadas já está quitada'
          USING ERRCODE = '22023';
      END IF;
      v_out := v_out || jsonb_build_object(
        'type', 'charge', 'id', v_charge.id,
        'label', v_charge.description,
        'amount', v_charge.amount - v_paid
      );
    ELSE
      RAISE EXCEPTION 'Item inválido' USING ERRCODE = '22023';
    END IF;
  END LOOP;

  INSERT INTO public.member_payment_reports (chapter_id, member_id, amount, items, note)
  VALUES (v_chapter.id, v_member.id, round(_amount, 2), v_out,
          nullif(left(trim(coalesce(_note, '')), 500), ''))
  RETURNING id INTO v_id;

  RETURN jsonb_build_object('id', v_id, 'chapter_id', v_chapter.id);
END;
$$;
REVOKE ALL ON FUNCTION public.submit_public_payment_report(text, text, date, numeric, jsonb, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.submit_public_payment_report(text, text, date, numeric, jsonb, text) TO anon, authenticated;

-- Pendentes do membro, para o portal mostrar "aguardando conferência".
CREATE OR REPLACE FUNCTION public.get_public_pending_payment_reports(
  _token text,
  _demolay_id text,
  _birth_date date
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_chapter public.chapters%ROWTYPE;
  v_member public.members%ROWTYPE;
BEGIN
  v_chapter := public.resolve_lobby_chapter_by_token(_token);
  SELECT * INTO v_member FROM public.members
   WHERE chapter_id = v_chapter.id
     AND public.normalize_demolay_id(demolay_id) = public.normalize_demolay_id(nullif(trim(coalesce(_demolay_id, '')), ''))
   LIMIT 1;
  IF NOT FOUND OR (v_member.birth_date IS NOT NULL
     AND (_birth_date IS NULL OR _birth_date <> v_member.birth_date)) THEN
    RAISE EXCEPTION 'Membro não encontrado neste capítulo' USING ERRCODE = 'P0002';
  END IF;
  RETURN coalesce((
    SELECT jsonb_agg(jsonb_build_object(
      'id', r.id, 'amount', r.amount, 'items', r.items,
      'status', r.status, 'review_note', r.review_note, 'created_at', r.created_at
    ) ORDER BY r.created_at DESC)
    FROM public.member_payment_reports r
    WHERE r.member_id = v_member.id
      AND (r.status = 'pendente' OR r.reviewed_at > now() - interval '30 days')
  ), '[]'::jsonb);
END;
$$;
REVOKE ALL ON FUNCTION public.get_public_pending_payment_reports(text, text, date) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.get_public_pending_payment_reports(text, text, date) TO anon, authenticated;

-- ---------------------------------------------------------------------------
-- review_payment_report: confirmar (baixa automática) ou recusar.
-- SECURITY INVOKER: as baixas passam pelas mesmas RLS/auditoria da tesouraria.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.review_payment_report(
  _report_id uuid,
  _action text,
  _paid_at date DEFAULT NULL,
  _note text DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public
AS $$
DECLARE
  v_r public.member_payment_reports%ROWTYPE;
  v_item jsonb;
  v_due public.member_dues%ROWTYPE;
  v_charge public.member_charges%ROWTYPE;
  v_member_name text;
  v_paid numeric;
  v_remaining numeric;
  v_amount numeric;
  v_cash uuid;
  v_date date := coalesce(_paid_at, (now() AT TIME ZONE 'America/Sao_Paulo')::date);
  v_settled int := 0;
  v_skipped int := 0;
  v_months text[] := ARRAY[
    'Janeiro','Fevereiro','Março','Abril','Maio','Junho',
    'Julho','Agosto','Setembro','Outubro','Novembro','Dezembro'
  ];
BEGIN
  SELECT * INTO v_r FROM public.member_payment_reports WHERE id = _report_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Pagamento informado não encontrado' USING ERRCODE = 'P0002';
  END IF;
  IF auth.uid() IS NULL OR NOT public.has_permission(v_r.chapter_id, 'tesouraria') THEN
    RAISE EXCEPTION 'Só a tesouraria pode confirmar ou recusar pagamentos'
      USING ERRCODE = '42501';
  END IF;
  IF v_r.status <> 'pendente' THEN
    RAISE EXCEPTION 'Este pagamento já foi conferido' USING ERRCODE = '22023';
  END IF;
  IF _action NOT IN ('confirmar', 'recusar') THEN
    RAISE EXCEPTION 'Ação inválida';
  END IF;

  IF _action = 'confirmar' THEN
    SELECT full_name INTO v_member_name FROM public.members WHERE id = v_r.member_id;

    FOR v_item IN SELECT * FROM jsonb_array_elements(v_r.items) LOOP
      IF v_item->>'type' = 'due' THEN
        SELECT * INTO v_due FROM public.member_dues
         WHERE id = (v_item->>'id')::uuid AND chapter_id = v_r.chapter_id FOR UPDATE;
        IF NOT FOUND OR v_due.status <> 'em_aberto' THEN
          v_skipped := v_skipped + 1;
          CONTINUE;
        END IF;
        v_amount := (v_item->>'amount')::numeric;
        v_cash := v_due.cash_entry_id;
        IF v_cash IS NULL AND v_amount > 0 THEN
          INSERT INTO public.cash_entries (
            chapter_id, kind, category, description, amount, entry_date, created_by
          ) VALUES (
            v_r.chapter_id, 'entrada', 'Mensalidades',
            'Mensalidade - ' || coalesce(v_member_name, 'Membro') || ' - '
              || v_months[v_due.competence_month] || '/' || v_due.competence_year,
            v_amount, v_date, auth.uid()
          ) RETURNING id INTO v_cash;
        END IF;
        UPDATE public.member_dues
           SET status = 'pago', amount = v_amount, paid_at = v_date, cash_entry_id = v_cash
         WHERE id = v_due.id;
        v_settled := v_settled + 1;

      ELSIF v_item->>'type' = 'charge' THEN
        SELECT * INTO v_charge FROM public.member_charges
         WHERE id = (v_item->>'id')::uuid AND chapter_id = v_r.chapter_id
           AND deleted_at IS NULL FOR UPDATE;
        IF NOT FOUND OR v_charge.status IN ('pago', 'isento') THEN
          v_skipped := v_skipped + 1;
          CONTINUE;
        END IF;
        SELECT coalesce(sum(amount), 0) INTO v_paid
          FROM public.member_charge_payments
         WHERE charge_id = v_charge.id AND deleted_at IS NULL;
        v_remaining := v_charge.amount - v_paid;
        IF v_remaining <= 0 THEN
          v_skipped := v_skipped + 1;
          CONTINUE;
        END IF;
        INSERT INTO public.cash_entries (
          chapter_id, kind, category, subcategory, description, amount, entry_date, created_by
        ) VALUES (
          v_r.chapter_id, v_charge.kind, v_charge.category, v_charge.subcategory,
          v_charge.description || ' - ' || coalesce(v_member_name, 'Membro'),
          v_remaining, v_date, auth.uid()
        ) RETURNING id INTO v_cash;
        INSERT INTO public.member_charge_payments (
          chapter_id, charge_id, amount, paid_at, cash_entry_id, notes, created_by
        ) VALUES (
          v_r.chapter_id, v_charge.id, v_remaining, v_date, v_cash,
          'Informado pelo membro no link público', auth.uid()
        );
        UPDATE public.member_charges
           SET status = 'pago', paid_at = v_date, cash_entry_id = v_cash
         WHERE id = v_charge.id;
        v_settled := v_settled + 1;
      END IF;
    END LOOP;
  END IF;

  UPDATE public.member_payment_reports
     SET status = CASE WHEN _action = 'confirmar' THEN 'confirmado' ELSE 'recusado' END,
         review_note = nullif(left(trim(coalesce(_note, '')), 500), ''),
         reviewed_by = auth.uid(),
         reviewed_at = now()
   WHERE id = v_r.id;

  RETURN jsonb_build_object('settled', v_settled, 'skipped', v_skipped);
END;
$$;
REVOKE ALL ON FUNCTION public.review_payment_report(uuid, text, date, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.review_payment_report(uuid, text, date, text) TO authenticated;

-- review_payment_report é INVOKER e atualiza a tabela: libera o UPDATE só p/ tesouraria.
DROP POLICY IF EXISTS member_payment_reports_update ON public.member_payment_reports;
CREATE POLICY member_payment_reports_update ON public.member_payment_reports
  FOR UPDATE TO authenticated
  USING (public.has_permission(chapter_id, 'tesouraria'))
  WITH CHECK (public.has_permission(chapter_id, 'tesouraria'));
