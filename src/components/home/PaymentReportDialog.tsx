import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { toast } from "sonner";
import { ExternalLink, Loader2 } from "lucide-react";
import {
  getPaymentReceiptUrl,
  reviewPaymentReport,
  type PaymentReport,
} from "@/lib/payment-reports.functions";
import { formatBRL, formatDateTimeBR } from "@/lib/format";
import { todayYmd } from "@/lib/timezone";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";

/** Texto do aviso: "Fulano pagou R$ XX referente a …". */
export function paymentReportNotice(r: PaymentReport) {
  const labels = r.items.map((it) => it.label);
  const ref =
    labels.length <= 2
      ? labels.join(" e ")
      : `${labels.slice(0, 2).join(", ")} e mais ${labels.length - 2}`;
  return {
    label: `${r.member_name} pagou ${formatBRL(r.amount)}`,
    detail: `Referente a ${ref}`,
  };
}

export function PaymentReportDialog({
  report,
  chapterId,
  canReview,
  onClose,
}: {
  report: PaymentReport | null;
  chapterId: string;
  canReview: boolean;
  onClose: () => void;
}) {
  const qc = useQueryClient();
  const [paidAt, setPaidAt] = useState(todayYmd());
  const [refusing, setRefusing] = useState(false);
  const [reason, setReason] = useState("");

  const receiptQ = useQuery({
    queryKey: ["payment-receipt-url", report?.receipt_path],
    queryFn: () => getPaymentReceiptUrl({ data: { path: report!.receipt_path! } }),
    enabled: Boolean(report?.receipt_path),
    staleTime: 240_000,
  });

  const review = useMutation({
    mutationFn: (action: "confirmar" | "recusar") =>
      reviewPaymentReport({
        data: {
          reportId: report!.id,
          action,
          paidAt: action === "confirmar" ? paidAt : undefined,
          note: action === "recusar" ? reason.trim() || undefined : undefined,
        },
      }),
    onSuccess: (res, action) => {
      if (action === "confirmar") {
        toast.success(
          res.skipped > 0
            ? `Baixa feita em ${res.settled} ${res.settled === 1 ? "item" : "itens"}; ${res.skipped} já estava${res.skipped === 1 ? "" : "m"} quitado${res.skipped === 1 ? "" : "s"}`
            : `Baixa feita em ${res.settled} ${res.settled === 1 ? "item" : "itens"}`,
        );
      } else {
        toast.success("Pagamento recusado");
      }
      void qc.invalidateQueries({ queryKey: ["payment-reports-pending", chapterId] });
      void qc.invalidateQueries({ queryKey: ["dashboard-finance", chapterId] });
      void qc.invalidateQueries({ queryKey: ["dues-year", chapterId] });
      setRefusing(false);
      setReason("");
      onClose();
    },
    onError: (e: Error) => toast.error(e.message),
  });

  const itemsTotal = report ? report.items.reduce((s, it) => s + Number(it.amount), 0) : 0;
  const diff = report ? Math.abs(report.amount - itemsTotal) > 0.009 : false;
  const isPdf = report?.receipt_path?.endsWith(".pdf");

  return (
    <Dialog open={Boolean(report)} onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="max-h-[90svh] overflow-y-auto sm:max-w-lg">
        {report ? (
          <>
            <DialogHeader>
              <DialogTitle>
                {report.member_name} pagou {formatBRL(report.amount)}
              </DialogTitle>
              <DialogDescription>
                Informado pelo membro em {formatDateTimeBR(report.created_at)}
              </DialogDescription>
            </DialogHeader>

            <div className="space-y-4 text-sm">
              <div>
                <p className="mb-1.5 text-xs font-medium text-muted-foreground">Referente a</p>
                <ul className="divide-y divide-border rounded-md border border-border">
                  {report.items.map((it) => (
                    <li
                      key={`${it.type}:${it.id}`}
                      className="flex justify-between gap-3 px-3 py-2"
                    >
                      <span className="min-w-0 truncate">{it.label}</span>
                      <span className="tabular-nums text-muted-foreground">
                        {formatBRL(Number(it.amount))}
                      </span>
                    </li>
                  ))}
                </ul>
                {diff ? (
                  <p className="mt-1.5 text-xs text-amber-700 dark:text-amber-400">
                    O valor informado ({formatBRL(report.amount)}) é diferente da soma dos itens (
                    {formatBRL(itemsTotal)}). Ao confirmar, cada item recebe baixa pelo valor da
                    lista.
                  </p>
                ) : null}
              </div>

              {report.note ? (
                <div>
                  <p className="mb-1 text-xs font-medium text-muted-foreground">Observação</p>
                  <p className="whitespace-pre-wrap">{report.note}</p>
                </div>
              ) : null}

              <div>
                <p className="mb-1.5 text-xs font-medium text-muted-foreground">Comprovante</p>
                {!report.receipt_path ? (
                  <p className="text-muted-foreground">Nenhum comprovante anexado.</p>
                ) : receiptQ.isLoading ? (
                  <Loader2 className="h-4 w-4 animate-spin text-muted-foreground" />
                ) : receiptQ.data ? (
                  isPdf ? (
                    <a
                      href={receiptQ.data.url}
                      target="_blank"
                      rel="noreferrer"
                      className="inline-flex items-center gap-1.5 underline"
                    >
                      Abrir PDF <ExternalLink className="h-3.5 w-3.5" />
                    </a>
                  ) : (
                    <a href={receiptQ.data.url} target="_blank" rel="noreferrer">
                      <img
                        src={receiptQ.data.url}
                        alt="Comprovante de pagamento"
                        className="max-h-80 w-full rounded-md border border-border object-contain"
                      />
                    </a>
                  )
                ) : (
                  <p className="text-muted-foreground">Comprovante indisponível.</p>
                )}
              </div>

              {canReview && !refusing ? (
                <div className="max-w-[200px]">
                  <Label htmlFor="pr-paid-at">Data do pagamento</Label>
                  <Input
                    id="pr-paid-at"
                    type="date"
                    value={paidAt}
                    onChange={(e) => setPaidAt(e.target.value)}
                  />
                </div>
              ) : null}
              {canReview && refusing ? (
                <div>
                  <Label htmlFor="pr-reason">Motivo da recusa (o membro verá)</Label>
                  <Textarea
                    id="pr-reason"
                    rows={2}
                    maxLength={500}
                    value={reason}
                    onChange={(e) => setReason(e.target.value)}
                  />
                </div>
              ) : null}
              {!canReview ? (
                <p className="text-xs text-muted-foreground">
                  Somente a tesouraria pode confirmar ou recusar este pagamento.
                </p>
              ) : null}
            </div>

            {canReview ? (
              <DialogFooter className="gap-2">
                {refusing ? (
                  <>
                    <Button variant="ghost" onClick={() => setRefusing(false)}>
                      Voltar
                    </Button>
                    <Button
                      variant="destructive"
                      disabled={review.isPending || !reason.trim()}
                      onClick={() => review.mutate("recusar")}
                    >
                      Recusar pagamento
                    </Button>
                  </>
                ) : (
                  <>
                    <Button variant="outline" onClick={() => setRefusing(true)}>
                      Recusar
                    </Button>
                    <Button
                      disabled={review.isPending || !paidAt}
                      onClick={() => review.mutate("confirmar")}
                    >
                      {review.isPending ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : null}
                      Confirmar e dar baixa
                    </Button>
                  </>
                )}
              </DialogFooter>
            ) : null}
          </>
        ) : null}
      </DialogContent>
    </Dialog>
  );
}
