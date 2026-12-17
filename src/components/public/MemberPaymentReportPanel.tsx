import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useMemo, useRef, useState } from "react";
import { toast } from "sonner";
import { CheckCircle2, Clock, Loader2, Paperclip, Send, X, XCircle } from "lucide-react";
import {
  listPublicPaymentReports,
  submitPublicPaymentReport,
} from "@/lib/payment-reports.functions";
import { MONTH_SHORT } from "@/lib/dues-rules";
import { formatBRL, formatDateTimeBR } from "@/lib/format";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";

export type PayableItem = {
  type: "due" | "charge";
  id: string;
  label: string;
  amount: number;
};

const MAX_BYTES = 3 * 1024 * 1024;
const ACCEPT = "image/jpeg,image/png,image/webp,image/heic,image/heif,application/pdf";

function fileToBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result).split(",")[1] ?? "");
    reader.onerror = () => reject(new Error("Não foi possível ler o arquivo"));
    reader.readAsDataURL(file);
  });
}

function parseMoney(v: string): number {
  const n = Number(v.replace(/\./g, "").replace(",", "."));
  return Number.isFinite(n) ? n : NaN;
}

/** Monta a lista de pendências pagáveis a partir dos dados do portal. */
export function buildPayableItems(input: {
  dues: {
    id: string;
    competence_year: number;
    competence_month: number;
    status: string;
    amount: number | string;
  }[];
  charges: { id: string; description: string; status: string; remaining: number }[];
  includeDues: boolean;
  isFuture: (year: number, month: number) => boolean;
}): PayableItem[] {
  const out: PayableItem[] = [];
  if (input.includeDues) {
    for (const d of input.dues) {
      if (d.status !== "em_aberto" || input.isFuture(d.competence_year, d.competence_month))
        continue;
      out.push({
        type: "due",
        id: d.id,
        label: `Mensalidade ${MONTH_SHORT[d.competence_month - 1]}/${d.competence_year}`,
        amount: Number(d.amount) || 0,
      });
    }
  }
  for (const c of input.charges) {
    if (c.status === "isento" || c.status === "pago" || c.remaining <= 0) continue;
    out.push({ type: "charge", id: c.id, label: c.description, amount: c.remaining });
  }
  return out;
}

export function MemberPaymentReportPanel({
  token,
  demolayId,
  birthDate,
  items,
}: {
  token: string;
  demolayId: string;
  birthDate: string;
  items: PayableItem[];
}) {
  const qc = useQueryClient();
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [amountText, setAmountText] = useState("");
  const [note, setNote] = useState("");
  const [file, setFile] = useState<File | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);

  const reportsKey = ["public-payment-reports", token, demolayId, birthDate] as const;
  const reportsQ = useQuery({
    queryKey: reportsKey,
    queryFn: () =>
      listPublicPaymentReports({
        data: { token, demolayId, birthDate: birthDate || undefined },
      }),
    retry: false,
  });
  const reports = useMemo(() => reportsQ.data ?? [], [reportsQ.data]);

  // Itens já enviados e aguardando conferência não podem ser reenviados.
  const pendingIds = useMemo(() => {
    const s = new Set<string>();
    for (const r of reports) {
      if (r.status !== "pendente") continue;
      for (const it of r.items) s.add(`${it.type}:${it.id}`);
    }
    return s;
  }, [reports]);

  const available = items.filter((it) => !pendingIds.has(`${it.type}:${it.id}`));
  const chosen = available.filter((it) => selected.has(`${it.type}:${it.id}`));
  const selectedTotal = chosen.reduce((s, it) => s + it.amount, 0);
  const amount = parseMoney(amountText);

  function toggle(key: string) {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  }

  const submit = useMutation({
    mutationFn: async () => {
      if (!file) throw new Error("Anexe o comprovante do pagamento.");
      const receipt = { mime: file.type, base64: await fileToBase64(file) };
      return submitPublicPaymentReport({
        data: {
          token,
          demolayId,
          birthDate: birthDate || undefined,
          amount,
          items: chosen.map((it) => ({ type: it.type, id: it.id })),
          note: note.trim() || undefined,
          receipt,
        },
      });
    },
    onSuccess: () => {
      toast.success("Pagamento enviado para conferência da tesouraria");
      setSelected(new Set());
      setAmountText("");
      setNote("");
      setFile(null);
      void qc.invalidateQueries({ queryKey: reportsKey });
    },
    onError: (e: Error) => toast.error(e.message || "Não foi possível enviar"),
  });

  function pickFile(f: File | undefined) {
    if (!f) return;
    if (!ACCEPT.split(",").includes(f.type)) {
      toast.error("Envie uma imagem ou PDF.");
      return;
    }
    if (f.size > MAX_BYTES) {
      toast.error("O comprovante deve ter até 3 MB.");
      return;
    }
    setFile(f);
  }

  const canSubmit = chosen.length > 0 && amount > 0 && Boolean(file) && !submit.isPending;

  return (
    <Card className="p-5">
      <h3 className="text-sm font-semibold">Informar pagamento</h3>
      <p className="mb-3 text-xs text-muted-foreground">
        Marque o que você pagou, informe o valor e anexe o comprovante (obrigatório). A tesouraria
        confere e dá a baixa.
      </p>

      {reports.length > 0 ? (
        <ul className="mb-4 space-y-2">
          {reports.map((r) => (
            <li
              key={r.id}
              className="flex items-start gap-2 rounded-md border border-border px-3 py-2 text-xs"
            >
              {r.status === "pendente" ? (
                <Clock className="mt-0.5 h-4 w-4 shrink-0 text-amber-600" />
              ) : r.status === "confirmado" ? (
                <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0 text-emerald-600" />
              ) : (
                <XCircle className="mt-0.5 h-4 w-4 shrink-0 text-rose-600" />
              )}
              <div className="min-w-0">
                <div className="font-medium">
                  {formatBRL(Number(r.amount))} ·{" "}
                  {r.status === "pendente"
                    ? "aguardando conferência"
                    : r.status === "confirmado"
                      ? "confirmado"
                      : "recusado"}
                </div>
                <div className="text-muted-foreground">
                  {r.items.map((it) => it.label).join(", ")} · {formatDateTimeBR(r.created_at)}
                </div>
                {r.status === "recusado" && r.review_note ? (
                  <div className="mt-0.5 text-rose-700 dark:text-rose-400">
                    Motivo: {r.review_note}
                  </div>
                ) : null}
              </div>
            </li>
          ))}
        </ul>
      ) : null}

      {available.length === 0 ? (
        <p className="text-sm text-muted-foreground">
          {items.length === 0
            ? "Nenhuma pendência em aberto."
            : "Todas as pendências já foram enviadas para conferência."}
        </p>
      ) : (
        <div className="space-y-4">
          <ul className="divide-y divide-border rounded-md border border-border">
            {available.map((it) => {
              const key = `${it.type}:${it.id}`;
              return (
                <li key={key}>
                  <label className="flex min-h-12 cursor-pointer select-none items-center gap-3 px-3 py-2.5 text-sm active:bg-muted/70">
                    <Checkbox
                      className="h-5 w-5 shrink-0"
                      checked={selected.has(key)}
                      onCheckedChange={() => toggle(key)}
                    />
                    <span className="min-w-0 flex-1 truncate">{it.label}</span>
                    <span className="tabular-nums text-muted-foreground">
                      {formatBRL(it.amount)}
                    </span>
                  </label>
                </li>
              );
            })}
          </ul>

          <div className="grid gap-3">
            <div>
              <Label htmlFor="pay-amount">Valor pago (R$)</Label>
              <Input
                id="pay-amount"
                inputMode="decimal"
                placeholder={
                  selectedTotal > 0 ? selectedTotal.toFixed(2).replace(".", ",") : "0,00"
                }
                value={amountText}
                onChange={(e) => setAmountText(e.target.value)}
              />
              {chosen.length > 0 ? (
                <p className="mt-1 text-xs text-muted-foreground">
                  Selecionado: {formatBRL(selectedTotal)}
                  {amount > 0 && Math.abs(amount - selectedTotal) > 0.009
                    ? " · valor diferente do total selecionado"
                    : ""}
                </p>
              ) : null}
            </div>
            <div>
              <Label>Comprovante</Label>
              <input
                ref={fileRef}
                type="file"
                accept={ACCEPT}
                className="hidden"
                onChange={(e) => {
                  pickFile(e.target.files?.[0]);
                  e.target.value = "";
                }}
              />
              {file ? (
                <div className="flex h-9 items-center gap-2 rounded-md border border-border px-3 text-sm">
                  <Paperclip className="h-4 w-4 shrink-0 text-muted-foreground" />
                  <span className="min-w-0 flex-1 truncate">{file.name}</span>
                  <button
                    type="button"
                    aria-label="Remover comprovante"
                    onClick={() => setFile(null)}
                    className="text-muted-foreground hover:text-foreground"
                  >
                    <X className="h-4 w-4" />
                  </button>
                </div>
              ) : (
                <Button
                  type="button"
                  variant="outline"
                  className="w-full"
                  onClick={() => fileRef.current?.click()}
                >
                  <Paperclip className="mr-2 h-4 w-4 shrink-0" />
                  <span className="truncate">Anexar imagem ou PDF</span>
                </Button>
              )}
            </div>
          </div>

          <div>
            <Label htmlFor="pay-note">Observação (opcional)</Label>
            <Textarea
              id="pay-note"
              rows={2}
              maxLength={500}
              placeholder="Ex.: Pix feito em 10/12"
              value={note}
              onChange={(e) => setNote(e.target.value)}
            />
          </div>

          <Button
            className="w-full sm:w-auto"
            disabled={!canSubmit}
            onClick={() => submit.mutate()}
          >
            {submit.isPending ? (
              <Loader2 className="mr-2 h-4 w-4 animate-spin" />
            ) : (
              <Send className="mr-2 h-4 w-4" />
            )}
            Enviar para a tesouraria
          </Button>
        </div>
      )}
    </Card>
  );
}
