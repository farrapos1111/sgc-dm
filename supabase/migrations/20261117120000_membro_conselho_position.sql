-- Conselho Consultivo do Capítulo:
--  * "Conselheiro Consultor" passa a se chamar "Consultor do Capítulo";
--  * novo cargo "Membro do Conselho" (vários titulares por vigência), logo após
--    o Consultor no quadro do conselho. Não concede permissões de acesso:
--    é um cargo de composição do Conselho (exige 21+ anos, como os demais).

DO $$
DECLARE
  v_id smallint;
BEGIN
  UPDATE public.positions
     SET label = 'Consultor do Capítulo'
   WHERE code = 'conselheiro_consultor';

  SELECT id INTO v_id FROM public.positions WHERE code = 'membro_conselho';
  IF v_id IS NULL THEN
    INSERT INTO public.positions (code, label, scope, sort_order, is_system)
    VALUES ('membro_conselho', 'Membro do Conselho', 'consultivo', 32, true)
    RETURNING id INTO v_id;
  END IF;

  INSERT INTO public.position_org_types (position_id, org_type, role_group, sort_order)
  VALUES (v_id, 'capitulo', 'conselho', 32)
  ON CONFLICT (position_id, org_type) DO UPDATE
    SET role_group = EXCLUDED.role_group,
        sort_order = EXCLUDED.sort_order;

  -- Cargos de titular único têm índice parcial; Consultor (25) e Membro do
  -- Conselho aceitam vários titulares na mesma vigência.
  DROP INDEX IF EXISTS public.member_positions_unique_single_seat;
  EXECUTE format(
    'CREATE UNIQUE INDEX member_positions_unique_single_seat
       ON public.member_positions (chapter_id, position_id, term_year, term_semester)
       WHERE position_id NOT IN (25, %s) AND ended_at IS NULL AND region_id IS NULL',
    v_id
  );
END $$;
