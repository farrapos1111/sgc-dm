import { createServerFn } from "@tanstack/react-start";
import { z } from "zod";
import { createClient } from "@supabase/supabase-js";
import { requireSupabaseAuth } from "@/integrations/supabase/auth-middleware";
import type { Database } from "@/integrations/supabase/types";

/** Pagamentos que o membro informa no link público (Área do membro). */

export const PAYMENT_RECEIPTS_BUCKET = "payment-receipts";
const MAX_RECEIPT_BYTES = 3 * 1024 * 1024;
const RECEIPT_MIME: Record<string, string> = {
  "image/jpeg": "jpg",
  "image/png": "png",
  "image/webp": "webp",
  "image/heic": "heic",
  "image/heif": "heif",
  "application/pdf": "pdf",
};

export type PaymentReportItem = {
  type: "due" | "charge";
  id: string;
  label: string;
  amount: number;
  year?: number;
  month?: number;
};

export type PaymentReport = {
  id: string;
  chapter_id: string;
  member_id: string;
  member_name: string;
  amount: number;
  items: PaymentReportItem[];
  note: string | null;
  receipt_path: string | null;
  status: "pendente" | "confirmado" | "recusado";
  review_note: string | null;
  created_at: string;
};

export type PublicPaymentReport = {
  id: string;
  amount: number;
  items: PaymentReportItem[];
  status: "pendente" | "confirmado" | "recusado";
  review_note: string | null;
  created_at: string;
};

function getPublicSupabase() {
  const url = process.env.SUPABASE_URL || process.env.VITE_SUPABASE_URL;
  const key = process.env.SUPABASE_PUBLISHABLE_KEY || process.env.VITE_SUPABASE_PUBLISHABLE_KEY;
  if (!url || !key) throw new Error("Supabase não configurado");
  return createClient<Database>(url, key, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
}

const memberAuth = {
  token: z.string().trim().min(16).max(128),
  demolayId: z.string().trim().min(3).max(40),
  birthDate: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/)
    .optional(),
};

/** Mensagens de validação do RPC (22023/P0002) são seguras para mostrar. */
function rpcError(error: { message: string; code?: string }): never {
  if (error.code === "22023" || error.code === "P0002") throw new Error(error.message);
  console.error("[payment-reports]", error.message);
  throw new Error("Não foi possível concluir a solicitação.");
}

export const submitPublicPaymentReport = createServerFn({ method: "POST" })
  .inputValidator((raw) =>
    z
      .object({
        ...memberAuth,
        amount: z.number().positive().max(100000),
        items: z
          .array(z.object({ type: z.enum(["due", "charge"]), id: z.string().uuid() }))
          .min(1)
          .max(60),
        note: z.string().trim().max(500).optional(),
        receipt: z.object(
          {
            mime: z.string().max(60),
            base64: z.string().max(Math.ceil((MAX_RECEIPT_BYTES * 4) / 3) + 8),
          },
          { required_error: "Anexe o comprovante do pagamento." },
        ),
      })
      .parse(raw),
  )
  .handler(async ({ data }) => {
    const { resolveTrustedClientIp } = await import("@/lib/trusted-client-ip");
    const { hashQuotaKey, isQuotaLocked } = await import("@/lib/rate-limit.server");
    const ip = await resolveTrustedClientIp();
    if (await isQuotaLocked("lobby_portal", hashQuotaKey(`${data.token}|${ip ?? "*"}`))) {
      throw new Error("Muitas tentativas. Aguarde 15 minutos e tente de novo.");
    }

    const ext = RECEIPT_MIME[data.receipt.mime] ?? "";
    if (!ext) throw new Error("Comprovante deve ser imagem ou PDF.");
    const receiptBytes = Buffer.from(data.receipt.base64, "base64");
    if (receiptBytes.length === 0 || receiptBytes.length > MAX_RECEIPT_BYTES) {
      throw new Error("Comprovante deve ter até 3 MB.");
    }

    const supabase = getPublicSupabase();
    const { data: res, error } = await supabase.rpc(
      "submit_public_payment_report" as never,
      {
        _token: data.token,
        _demolay_id: data.demolayId,
        _birth_date: data.birthDate ?? null,
        _amount: Math.round(data.amount * 100) / 100,
        _items: data.items,
        _note: data.note ?? null,
      } as never,
    );
    if (error) rpcError(error);
    const { id, chapter_id } = res as unknown as { id: string; chapter_id: string };

    // Comprovante é obrigatório: sem upload, o envio é desfeito.
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
    const path = `${chapter_id}/${id}.${ext}`;
    const up = await supabaseAdmin.storage
      .from(PAYMENT_RECEIPTS_BUCKET)
      .upload(path, receiptBytes, { contentType: data.receipt.mime, upsert: false });
    const linked = up.error
      ? up
      : await supabaseAdmin
          .from("member_payment_reports" as never)
          .update({ receipt_path: path } as never)
          .eq("id", id);
    if (up.error || linked.error) {
      console.error("[payment-reports] comprovante:", (up.error ?? linked.error)?.message);
      await supabaseAdmin
        .from("member_payment_reports" as never)
        .delete()
        .eq("id", id);
      if (!up.error) await supabaseAdmin.storage.from(PAYMENT_RECEIPTS_BUCKET).remove([path]);
      throw new Error("Não foi possível enviar o comprovante. Tente de novo.");
    }
    return { ok: true, id };
  });

export const listPublicPaymentReports = createServerFn({ method: "POST" })
  .inputValidator((raw) => z.object(memberAuth).parse(raw))
  .handler(async ({ data }): Promise<PublicPaymentReport[]> => {
    const supabase = getPublicSupabase();
    const { data: res, error } = await supabase.rpc(
      "get_public_pending_payment_reports" as never,
      {
        _token: data.token,
        _demolay_id: data.demolayId,
        _birth_date: data.birthDate ?? null,
      } as never,
    );
    if (error) rpcError(error);
    return (res as unknown as PublicPaymentReport[]) ?? [];
  });

/** Pendentes do capítulo. RLS devolve vazio a quem não é Finanças/Tesouraria. */
export const listPendingPaymentReports = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((raw) => z.object({ chapterId: z.string().uuid() }).parse(raw))
  .handler(async ({ data, context }): Promise<PaymentReport[]> => {
    const { data: rows, error } = await context.supabase
      .from("member_payment_reports" as never)
      .select(
        "id, chapter_id, member_id, amount, items, note, receipt_path, status, review_note, created_at, members(full_name)",
      )
      .eq("chapter_id", data.chapterId)
      .eq("status", "pendente")
      .order("created_at", { ascending: true });
    if (error) throw new Error(error.message);
    return (
      (rows ?? []) as unknown as Array<
        Omit<PaymentReport, "member_name"> & { members: { full_name: string } | null }
      >
    ).map(({ members, ...r }) => ({
      ...r,
      amount: Number(r.amount),
      member_name: members?.full_name ?? "Membro",
    }));
  });

export const getPaymentReceiptUrl = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((raw) => z.object({ path: z.string().min(3).max(200) }).parse(raw))
  .handler(async ({ data, context }) => {
    const { data: signed, error } = await context.supabase.storage
      .from(PAYMENT_RECEIPTS_BUCKET)
      .createSignedUrl(data.path, 300);
    if (error) throw new Error("Comprovante indisponível");
    return { url: signed.signedUrl };
  });

export const reviewPaymentReport = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((raw) =>
    z
      .object({
        reportId: z.string().uuid(),
        action: z.enum(["confirmar", "recusar"]),
        paidAt: z
          .string()
          .regex(/^\d{4}-\d{2}-\d{2}$/)
          .optional(),
        note: z.string().trim().max(500).optional(),
      })
      .parse(raw),
  )
  .handler(async ({ data, context }) => {
    const { data: res, error } = await context.supabase.rpc(
      "review_payment_report" as never,
      {
        _report_id: data.reportId,
        _action: data.action,
        _paid_at: data.paidAt ?? null,
        _note: data.note ?? null,
      } as never,
    );
    if (error) throw new Error(error.message);
    return res as unknown as { settled: number; skipped: number };
  });
