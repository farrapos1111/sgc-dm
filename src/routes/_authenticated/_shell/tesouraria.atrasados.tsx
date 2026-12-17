import { createFileRoute } from "@tanstack/react-router";
import { keepPreviousData, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useMemo, useState } from "react";
import { toast } from "sonner";
import {
  Copy,
  FileText,
  Mail,
  MessageCircle,
  Search,
  X,
  AlertTriangle,
  CheckCheck,
  Loader2,
} from "lucide-react";
import { PageHeader } from "@/components/PageHeader";
import { EmptyState } from "@/components/EmptyState";
import { Card } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Badge } from "@/components/ui/badge";
import { Textarea } from "@/components/ui/textarea";
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Sheet, SheetContent, SheetFooter, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { useActiveChapter } from "@/context/ActiveChapterContext";
import { useIsMobile } from "@/hooks/use-mobile";
import { useChapterAccess } from "@/hooks/useChapterAccess";
import { formatBRL, formatDateBR } from "@/lib/format";
import { chapterFoundedAt } from "@/lib/terms";
import {
  addChargePayment,
  getFinanceSigners,
  listMemberCharges,
  upsertDue,
  listYearDues,
  sendDueReminderEmail,
  sendDueReminderEmails,
} from "@/lib/finance.functions";
import {
  getChapterDefaultDuesAmount,
  isChapterDuesEnabled,
  type DueMemberLite,
} from "@/lib/dues-rules";
import {
  buildOverdueReportMessage,
  buildReminderMessage,
  openWhatsAppChat,
  classifyOpenChargesByMember,
  classifyOpenMonthsForMember,
  normalizeWhatsAppDigits,
  type ReminderChargeLine,
  type ReminderMemberSummary,
} from "@/lib/dues-reminder";
import { EMPTY_LIST } from "@/lib/utils";
import { todayYmd } from "@/lib/timezone";

export const Route = createFileRoute("/_authenticated/_shell/tesouraria/atrasados")({
  head: () => ({
    meta: [
      { title: "Atrasados — Templo Virtual" },
      {
        name: "description",
        content:
          "Mensalidades e cobranças em atraso por membro, com mensagem para WhatsApp ou e-mail.",
      },
    ],
  }),
  component: Atrasados,
});

type DueRow = {
  id: string;
  member_id: string;
  amount: number | string;
  status: string;
  paid_at: string | null;
  competence_year: number;
  competence_month: number;
  cash_entry_id: string | null;
};

type YearDuesData = {
  members: DueMemberLite[];
  dues: DueRow[];
  defaultAmount: number;
};

const DUES_STALE_MS = 60_000;

function duesYearKey(chapterId: string, year: number) {
  return ["dues-year", chapterId, year] as const;
}

type MemberRow = {
  member: DueMemberLite;
  summary: ReminderMemberSummary;
  openCharges: ReminderChargeLine[];
  overdueCharges: ReminderChargeLine[];
  chargesTotal: number;
  grandTotal: number;
};

function hasOpenBalance(row: MemberRow) {
  return row.summary.months.length > 0 || row.openCharges.length > 0;
}

function BulkEmailList({
  rows,
  selected,
  onToggle,
  onToggleAll,
}: {
  rows: MemberRow[];
  selected: Set<string>;
  onToggle: (id: string, checked: boolean) => void;
  onToggleAll: (checked: boolean) => void;
}) {
  const withEmail = rows.filter((row) => row.member.email?.trim());
  const allChecked = withEmail.length > 0 && withEmail.every((row) => selected.has(row.member.id));

  return (
    <div className="min-h-0 flex-1 overflow-y-auto">
      <label className="flex items-center gap-3 border-b px-1 py-2 text-sm font-medium">
        <Checkbox
          checked={allChecked}
          onCheckedChange={(value) => onToggleAll(value === true)}
          disabled={withEmail.length === 0}
          aria-label="Selecionar todos com e-mail"
        />
        Selecionar todos com e-mail
      </label>
      <ul>
        {rows.map((row) => {
          const email = row.member.email?.trim() ?? "";
          const checked = selected.has(row.member.id);
          return (
            <li key={row.member.id}>
              <label
                className={`flex items-start gap-3 px-1 py-2.5 text-sm ${
                  email ? "cursor-pointer" : "cursor-not-allowed opacity-60"
                }`}
              >
                <Checkbox
                  className="mt-0.5"
                  checked={checked}
                  disabled={!email}
                  onCheckedChange={(value) => onToggle(row.member.id, value === true)}
                  aria-label={row.member.full_name}
                />
                <span className="min-w-0 flex-1">
                  <span className="block truncate font-medium">{row.member.full_name}</span>
                  <span className="block truncate text-xs text-muted-foreground">
                    {email || "Sem e-mail"} · {formatBRL(row.grandTotal)}
                  </span>
                </span>
              </label>
            </li>
          );
        })}
      </ul>
    </div>
  );
}

function Atrasados() {
  const { active } = useActiveChapter();
  const { can, canScreen } = useChapterAccess();
  const isMobile = useIsMobile();
  const now = useMemo(() => new Date(), []);
  const [year, setYear] = useState(now.getFullYear());
  const [search, setSearch] = useState("");
  const [onlyOverdue, setOnlyOverdue] = useState(false);
  /** Observações livres por membro (incluídas no relatório). */
  const [observations, setObservations] = useState<Record<string, string>>({});
  const [reportOpen, setReportOpen] = useState(false);
  const [reportText, setReportText] = useState("");
  const [sendingMemberId, setSendingMemberId] = useState<string | null>(null);
  const [bulkOpen, setBulkOpen] = useState(false);
  const [bulkRows, setBulkRows] = useState<MemberRow[]>([]);
  const [bulkSelected, setBulkSelected] = useState<Set<string>>(new Set());

  const qc = useQueryClient();
  /** Itens marcados para baixa, por membro: "due:ano-mês" | "charge:id". */
  const [paySel, setPaySel] = useState<Record<string, string[]>>({});
  const [payDate, setPayDate] = useState(todayYmd());
  const [payingMemberId, setPayingMemberId] = useState<string | null>(null);

  const chapterId = active?.chapter_id;
  const canPay = can("tesouraria");
  const canView = canScreen("mensalidades", "view") || can("tesouraria") || can("admin");

  useEffect(() => {
    setObservations({});
    setPaySel({});
  }, [year, chapterId]);

  /** Linha inteira clicável, com área de toque de 44px no celular. */
  const payRowCls = canPay
    ? "-mx-1.5 flex min-h-11 cursor-pointer select-none items-center gap-2.5 rounded-md px-1.5 py-1 hover:bg-muted/40 active:bg-muted/70 sm:min-h-8"
    : "flex items-center gap-1.5";

  function isPaySel(memberId: string, key: string) {
    return paySel[memberId]?.includes(key) ?? false;
  }
  function togglePay(memberId: string, key: string) {
    setPaySel((prev) => {
      const cur = prev[memberId] ?? [];
      return {
        ...prev,
        [memberId]: cur.includes(key) ? cur.filter((k) => k !== key) : [...cur, key],
      };
    });
  }
  function selectedFor(row: MemberRow) {
    const keys = paySel[row.member.id] ?? [];
    const months = row.summary.months.filter((m) => keys.includes(`due:${m.year}-${m.month}`));
    const chargeLines = row.openCharges.filter((c) => keys.includes(`charge:${c.id}`));
    const total =
      months.reduce((s, m) => s + m.amount, 0) + chargeLines.reduce((s, c) => s + c.amount, 0);
    return { months, chargeLines, total, count: months.length + chargeLines.length };
  }

  const settle = useMutation({
    mutationFn: async (row: MemberRow) => {
      const sel = selectedFor(row);
      setPayingMemberId(row.member.id);
      let done = 0;
      try {
        for (const m of sel.months) {
          await upsertDue({
            data: {
              chapterId: chapterId!,
              memberId: row.member.id,
              year: m.year,
              month: m.month,
              amount: m.amount,
              status: "pago",
              paidAt: payDate,
            },
          });
          done += 1;
        }
        for (const c of sel.chargeLines) {
          await addChargePayment({
            data: { chapterId: chapterId!, chargeId: c.id, amount: c.amount, paidAt: payDate },
          });
          done += 1;
        }
      } catch (e) {
        throw new Error(
          `${done > 0 ? `${done} de ${sel.count} itens baixados. ` : ""}${(e as Error).message}`,
        );
      }
      return { count: sel.count, total: sel.total };
    },
    onSuccess: (res, row) => {
      toast.success(
        `Baixa de ${res.count} ${res.count === 1 ? "item" : "itens"} (${formatBRL(res.total)}) para ${row.member.full_name}`,
      );
      setPaySel((prev) => ({ ...prev, [row.member.id]: [] }));
    },
    onError: (e: Error) => toast.error(e.message),
    onSettled: () => {
      setPayingMemberId(null);
      void qc.invalidateQueries({ queryKey: ["dues-year", chapterId] });
      void qc.invalidateQueries({ queryKey: ["member-charges", chapterId] });
      void qc.invalidateQueries({ queryKey: ["dashboard-finance", chapterId] });
    },
  });
  const duesEnabled = isChapterDuesEnabled(active?.chapter);
  const defaultFromSettings = getChapterDefaultDuesAmount(active?.chapter);
  const pixKey =
    typeof active?.chapter?.settings?.pix_key === "string" ? active.chapter.settings.pix_key : null;

  const availableYears = useMemo(() => {
    const founded = chapterFoundedAt(active?.chapter);
    const start = founded ? Number(founded.slice(0, 4)) : now.getFullYear() - 2;
    const years: number[] = [];
    for (let y = now.getFullYear(); y >= start; y--) years.push(y);
    return years;
  }, [active?.chapter, now]);

  const { data, isLoading, isError, error, refetch } = useQuery({
    queryKey: duesYearKey(chapterId ?? "", year),
    enabled: !!chapterId && duesEnabled && canView,
    staleTime: DUES_STALE_MS,
    placeholderData: keepPreviousData,
    queryFn: async () =>
      (await listYearDues({
        data: { chapterId: chapterId!, year, ensure: true },
      })) as YearDuesData,
  });

  const { data: charges = [] } = useQuery({
    queryKey: ["member-charges", chapterId, "atrasados", year],
    enabled: !!chapterId && duesEnabled && canView,
    staleTime: DUES_STALE_MS,
    queryFn: () =>
      listMemberCharges({
        data: { chapterId: chapterId!, status: "em_aberto", year },
      }),
  });

  const { data: signers = [] } = useQuery({
    queryKey: ["finance-signers", chapterId],
    enabled: !!chapterId && duesEnabled && canView,
    staleTime: 5 * 60_000,
    queryFn: () => getFinanceSigners({ data: { chapterId: chapterId! } }),
  });

  const treasurerName = signers.find((s) => s.role === "Tesoureiro")?.name?.trim() || "";

  const defaultAmount = data?.defaultAmount ?? defaultFromSettings;
  const members = (data?.members ?? EMPTY_LIST) as DueMemberLite[];
  const dues = (data?.dues ?? EMPTY_LIST) as DueRow[];

  const openChargesByMember = useMemo(() => classifyOpenChargesByMember(charges), [charges]);

  const rows = useMemo((): MemberRow[] => {
    const byId = new Map<string, MemberRow>();

    function pack(
      member: DueMemberLite,
      summary: ReminderMemberSummary,
      openCharges: ReminderChargeLine[],
    ): MemberRow {
      const overdueCharges = openCharges.filter((c) => c.kind === "atrasado");
      const chargesTotal = openCharges.reduce((s, c) => s + c.amount, 0);
      return {
        member,
        summary,
        openCharges,
        overdueCharges,
        chargesTotal,
        grandTotal: summary.total + chargesTotal,
      };
    }

    for (const member of members) {
      const summary = classifyOpenMonthsForMember(
        member.id,
        year,
        dues,
        defaultAmount,
        undefined,
        member,
      );
      byId.set(member.id, pack(member, summary, openChargesByMember.get(member.id) ?? []));
    }

    // Membros só com cobrança (fora da tabela de mensalidades do ano).
    for (const [memberId, openCharges] of openChargesByMember) {
      const sample = charges.find((c) => c.member_id === memberId);
      const existing = byId.get(memberId);
      if (existing) {
        const phone = existing.member.phone?.trim() || sample?.member_phone || null;
        const email = existing.member.email?.trim() || sample?.member_email || null;
        if (phone !== existing.member.phone || email !== existing.member.email) {
          byId.set(memberId, {
            ...existing,
            member: { ...existing.member, phone, email },
          });
        }
        continue;
      }
      const member: DueMemberLite = {
        id: memberId,
        full_name: sample?.member_name || "Membro",
        status: sample?.member_status || "regular",
        kind: sample?.member_kind || "senior",
        birth_date: sample?.member_birth_date ?? null,
        iniciacao_ordem: sample?.member_iniciacao_ordem ?? null,
        phone: sample?.member_phone ?? null,
        email: sample?.member_email ?? null,
      };
      const summary = classifyOpenMonthsForMember(
        memberId,
        year,
        dues,
        defaultAmount,
        undefined,
        member,
      );
      byId.set(memberId, pack(member, summary, openCharges));
    }

    return [...byId.values()];
  }, [members, dues, year, defaultAmount, openChargesByMember, charges]);

  const displayed = useMemo(() => {
    const q = search.trim().toLowerCase();
    let list = rows;
    if (q) {
      list = list.filter((r) => r.member.full_name.toLowerCase().includes(q));
    }
    if (onlyOverdue) {
      list = list.filter((r) => r.summary.overdueCount > 0 || r.overdueCharges.length > 0);
    }
    return [...list].sort((a, b) => {
      const ao = a.summary.overdueCount + a.overdueCharges.length;
      const bo = b.summary.overdueCount + b.overdueCharges.length;
      if (ao !== bo) return bo - ao;
      const at = a.grandTotal;
      const bt = b.grandTotal;
      if (at !== bt) return bt - at;
      return a.member.full_name.localeCompare(b.member.full_name, "pt-BR");
    });
  }, [rows, search, onlyOverdue]);

  const overdueMembers = useMemo(
    () => rows.filter((r) => r.summary.overdueCount > 0 || r.overdueCharges.length > 0).length,
    [rows],
  );
  const openTotal = useMemo(() => rows.reduce((s, r) => s + r.grandTotal, 0), [rows]);

  function messageFor(row: MemberRow): string {
    return buildReminderMessage({
      fullName: row.member.full_name,
      months: row.summary.months,
      total: row.summary.total,
      charges: row.openCharges,
      chargesTotal: row.chargesTotal,
      pixKey,
      treasurerName,
    });
  }

  function reportMembersFrom(list: MemberRow[]) {
    return list
      .filter((r) => r.summary.months.length > 0 || r.openCharges.length > 0)
      .map((r) => ({
        fullName: r.member.full_name,
        months: r.summary.months,
        charges: r.openCharges,
        monthsTotal: r.summary.total,
        chargesTotal: r.chargesTotal,
        grandTotal: r.grandTotal,
        observation: observations[r.member.id] ?? "",
      }));
  }

  function openReport() {
    const membersForReport = reportMembersFrom(displayed);
    if (membersForReport.length === 0) {
      toast.message("Nenhum membro com valores em aberto neste filtro");
      return;
    }
    setReportText(
      buildOverdueReportMessage({
        chapterName: active?.chapter?.name,
        year,
        members: membersForReport,
      }),
    );
    setReportOpen(true);
  }

  async function copyReport() {
    const text =
      reportText.trim() ||
      buildOverdueReportMessage({
        chapterName: active?.chapter?.name,
        year,
        members: reportMembersFrom(displayed),
      });
    if (!text.trim()) {
      toast.message("Relatório vazio");
      return;
    }
    try {
      await navigator.clipboard.writeText(text);
      toast.success("Relatório copiado");
    } catch {
      toast.error("Não foi possível copiar o relatório");
    }
  }

  async function copyMessage(row: MemberRow) {
    if (row.summary.months.length === 0 && row.openCharges.length === 0) {
      toast.message("Este membro está em dia");
      return;
    }
    try {
      await navigator.clipboard.writeText(messageFor(row));
      toast.success("Mensagem copiada");
    } catch {
      toast.error("Não foi possível copiar a mensagem");
    }
  }

  function openWhatsApp(row: MemberRow) {
    if (row.summary.months.length === 0 && row.openCharges.length === 0) {
      toast.message("Este membro está em dia");
      return;
    }
    openWhatsAppChat(row.member.phone, messageFor(row));
  }

  const sendEmail = useMutation({
    mutationFn: (row: MemberRow) =>
      sendDueReminderEmail({
        data: {
          chapterId: chapterId!,
          memberId: row.member.id,
          text: messageFor(row),
        },
      }),
    onMutate: (row) => setSendingMemberId(row.member.id),
    onSuccess: () => toast.success("E-mail enviado"),
    onError: (e: unknown) =>
      toast.error(e instanceof Error ? e.message : "Não foi possível enviar"),
    onSettled: () => setSendingMemberId(null),
  });

  function openBulkEmail() {
    const list = displayed.filter(hasOpenBalance);
    if (list.length === 0) {
      toast.message("Nenhum membro com valores em aberto neste filtro");
      return;
    }
    setBulkRows(list);
    setBulkSelected(
      new Set(list.filter((row) => row.member.email?.trim()).map((row) => row.member.id)),
    );
    setBulkOpen(true);
  }

  function toggleBulk(id: string, checked: boolean) {
    setBulkSelected((current) => {
      const next = new Set(current);
      if (checked) next.add(id);
      else next.delete(id);
      return next;
    });
  }

  function toggleBulkAll(checked: boolean) {
    setBulkSelected(
      checked
        ? new Set(bulkRows.filter((row) => row.member.email?.trim()).map((row) => row.member.id))
        : new Set(),
    );
  }

  const sendBulkEmail = useMutation({
    mutationFn: async () => {
      const items = bulkRows
        .filter((row) => bulkSelected.has(row.member.id))
        .map((row) => ({
          memberId: row.member.id,
          text: messageFor(row),
        }));
      const deliveries: {
        name: string;
        outcome: "sent" | "no_email" | "error";
        detail: string | null;
      }[] = [];
      for (let i = 0; i < items.length; i += 80) {
        const res = await sendDueReminderEmails({
          data: { chapterId: chapterId!, items: items.slice(i, i + 80) },
        });
        deliveries.push(...res.deliveries);
      }
      return { deliveries };
    },
    onSuccess: (res) => {
      const lines = res.deliveries.map((delivery) => {
        const status =
          delivery.outcome === "sent"
            ? "E-mail enviado"
            : delivery.outcome === "no_email"
              ? "Sem e-mail"
              : delivery.detail || "Erro ao enviar";
        return `${delivery.name} — ${status}`;
      });
      const description = <span className="block whitespace-pre-line">{lines.join("\n")}</span>;
      const sent = res.deliveries.filter((d) => d.outcome === "sent").length;
      if (sent === 0) {
        toast.error("Nenhum e-mail enviado", { description, duration: 12000 });
        return;
      }
      const pending = res.deliveries.length - sent;
      toast.success(pending ? "E-mails enviados em parte" : "E-mails enviados", {
        description,
        duration: 12000,
      });
      setBulkOpen(false);
    },
    onError: (e: unknown) =>
      toast.error(e instanceof Error ? e.message : "Não foi possível enviar"),
  });

  const bulkPicker = (
    <BulkEmailList
      rows={bulkRows}
      selected={bulkSelected}
      onToggle={toggleBulk}
      onToggleAll={toggleBulkAll}
    />
  );
  const bulkCount = bulkSelected.size;

  if (!active) {
    return (
      <EmptyState
        title="Selecione um capítulo"
        description="Escolha um capítulo ativo para ver as mensalidades."
      />
    );
  }

  if (!canView) {
    return (
      <div className="space-y-4">
        <PageHeader title="Atrasados" />
        <Card className="p-6 text-sm text-muted-foreground">
          Você não tem permissão para acessar atrasados neste capítulo.
        </Card>
      </div>
    );
  }

  if (!duesEnabled) {
    return (
      <div className="space-y-4">
        <PageHeader title="Atrasados" />
        <Card className="p-6 text-sm text-muted-foreground">
          Este capítulo não cobra mensalidade. Ative a opção em{" "}
          <span className="font-medium text-foreground">Configurações → Tesouraria</span>.
        </Card>
      </div>
    );
  }

  return (
    <div>
      <PageHeader
        title="Atrasados"
        subtitle={`Mensalidades (valor ${formatBRL(defaultAmount)}) e cobranças em aberto/atraso. Mensagem pronta para WhatsApp ou e-mail, com PIX e assinatura do Tesoureiro.`}
      />

      {!pixKey?.trim() ? (
        <div className="mb-4 flex items-start gap-2 rounded-[12px] border border-amber-200 bg-amber-50 px-3 py-2 text-sm text-amber-900 dark:border-amber-900/50 dark:bg-amber-950/30 dark:text-amber-200">
          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
          <span>
            Chave PIX do capítulo não configurada. A mensagem será montada sem o bloco do PIX.
            Configure em Gestão → Configurações → Tesouraria.
          </span>
        </div>
      ) : null}

      <div className="mb-4 flex flex-wrap items-end gap-2">
        <div>
          <Label className="mb-1.5 block text-xs text-muted-foreground">Ano</Label>
          <Select value={String(year)} onValueChange={(v) => setYear(Number(v))}>
            <SelectTrigger className="w-[120px]">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {availableYears.map((y) => (
                <SelectItem key={y} value={String(y)}>
                  {y}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
        <div className="min-w-[200px] flex-1">
          <Label className="mb-1.5 block text-xs text-muted-foreground">Buscar</Label>
          <div className="relative">
            <Search className="pointer-events-none absolute left-2.5 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
            <Input
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Nome do membro"
              className="pl-8 pr-8"
            />
            {search ? (
              <button
                type="button"
                className="absolute right-2 top-1/2 -translate-y-1/2 text-muted-foreground hover:text-foreground"
                onClick={() => setSearch("")}
                aria-label="Limpar busca"
              >
                <X className="h-4 w-4" />
              </button>
            ) : null}
          </div>
        </div>
        <Button
          type="button"
          variant={onlyOverdue ? "default" : "outline"}
          onClick={() => setOnlyOverdue((v) => !v)}
        >
          Só atrasados
          {overdueMembers > 0 ? (
            <Badge
              variant="secondary"
              className="ml-2 bg-rose-100 text-rose-800 dark:bg-rose-950/50 dark:text-rose-200"
            >
              {overdueMembers}
            </Badge>
          ) : null}
        </Button>
        <Button
          type="button"
          variant="outline"
          onClick={openBulkEmail}
          disabled={displayed.every((row) => !hasOpenBalance(row))}
        >
          <Mail className="mr-1.5 h-4 w-4" />
          E-mail em massa
        </Button>
        <Button
          type="button"
          variant="outline"
          onClick={openReport}
          disabled={displayed.every(
            (r) => r.summary.months.length === 0 && r.openCharges.length === 0,
          )}
        >
          <FileText className="mr-1.5 h-4 w-4" />
          Relatório
        </Button>
      </div>

      <div className="mb-4 grid gap-2 sm:grid-cols-3">
        <Card className="p-3">
          <div className="text-xs text-muted-foreground">Membros na lista</div>
          <div className="text-lg font-semibold">{displayed.length}</div>
        </Card>
        <Card className="p-3">
          <div className="text-xs text-muted-foreground">Com atraso</div>
          <div className="text-lg font-semibold text-rose-700 dark:text-rose-300">
            {overdueMembers}
          </div>
        </Card>
        <Card className="p-3">
          <div className="text-xs text-muted-foreground">Total em aberto</div>
          <div className="text-lg font-semibold">{formatBRL(openTotal)}</div>
        </Card>
      </div>

      {isLoading && !data ? (
        <p className="text-sm text-muted-foreground">Carregando…</p>
      ) : isError ? (
        <EmptyState
          title="Não foi possível carregar"
          description={(error as Error)?.message ?? "Erro desconhecido"}
          action={
            <Button variant="outline" onClick={() => void refetch()}>
              Tentar de novo
            </Button>
          }
        />
      ) : displayed.length === 0 ? (
        <EmptyState
          title="Nenhum membro encontrado"
          description={
            onlyOverdue
              ? "Ninguém com mensalidade ou cobrança atrasada neste filtro."
              : "Ajuste a busca ou o ano."
          }
        />
      ) : (
        <ul className="space-y-2">
          {displayed.map((row) => {
            const { member, summary, openCharges, overdueCharges, chargesTotal, grandTotal } = row;
            const openOnlyCharges = openCharges.filter((c) => c.kind === "em_aberto");
            const hasOpen = summary.months.length > 0 || openCharges.length > 0;
            const hasPhone = Boolean(normalizeWhatsAppDigits(member.phone));
            const hasEmail = Boolean(member.email?.trim());
            const highlighted = summary.overdueCount > 0 || overdueCharges.length > 0;
            const overdueItems = summary.overdueCount + overdueCharges.length;

            return (
              <li key={member.id}>
                <Card
                  className={`p-3 ${highlighted ? "border-rose-200 dark:border-rose-900/60" : ""}`}
                >
                  <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="truncate font-medium">{member.full_name}</span>
                        {highlighted ? (
                          <Badge className="bg-rose-100 text-rose-800 hover:bg-rose-100 dark:bg-rose-950/50 dark:text-rose-200">
                            {overdueItems} atrasad
                            {overdueItems === 1 ? "o" : "os"}
                          </Badge>
                        ) : hasOpen ? (
                          <Badge variant="secondary">Em aberto</Badge>
                        ) : (
                          <Badge
                            variant="secondary"
                            className="bg-emerald-100 text-emerald-800 dark:bg-emerald-950/40 dark:text-emerald-300"
                          >
                            Em dia
                          </Badge>
                        )}
                      </div>

                      {summary.months.length > 0 ? (
                        <ul className="mt-2 space-y-0.5 text-sm text-muted-foreground">
                          {summary.months.map((m) => (
                            <li key={`${m.year}-${m.month}`}>
                              <label className={payRowCls}>
                                {canPay ? (
                                  <Checkbox
                                    className="h-5 w-5 shrink-0"
                                    aria-label={`Selecionar ${m.label} para baixa`}
                                    checked={isPaySel(member.id, `due:${m.year}-${m.month}`)}
                                    onCheckedChange={() =>
                                      togglePay(member.id, `due:${m.year}-${m.month}`)
                                    }
                                  />
                                ) : null}
                                <span className="mr-1">{m.kind === "atrasado" ? "🔴" : "🟡"}</span>
                                {m.label} — {formatBRL(m.amount)}{" "}
                                <span className="text-xs">
                                  ({m.kind === "atrasado" ? "atrasado" : "vencimento hoje"})
                                </span>
                              </label>
                            </li>
                          ))}
                        </ul>
                      ) : null}

                      {overdueCharges.length > 0 ? (
                        <div className="mt-2">
                          <div className="text-xs font-medium uppercase tracking-wide text-rose-700 dark:text-rose-300">
                            Cobranças em atraso
                          </div>
                          <ul className="mt-1 space-y-0.5 text-sm text-muted-foreground">
                            {overdueCharges.map((c) => (
                              <li key={c.id}>
                                <label className={`${payRowCls} justify-between`}>
                                  <span className="flex min-w-0 items-center gap-2.5">
                                    {canPay ? (
                                      <Checkbox
                                        className="h-5 w-5 shrink-0"
                                        aria-label={`Selecionar ${c.description} para baixa`}
                                        checked={isPaySel(member.id, `charge:${c.id}`)}
                                        onCheckedChange={() =>
                                          togglePay(member.id, `charge:${c.id}`)
                                        }
                                      />
                                    ) : null}
                                    <span className="mr-1 leading-5">🔴</span>
                                    <span className="min-w-0 leading-5">
                                      <span className="text-foreground">{c.description}</span>
                                      <span className="block text-xs sm:ml-1 sm:inline">
                                        venc. {formatDateBR(c.dueDate)}
                                      </span>
                                    </span>
                                  </span>
                                  <span className="shrink-0 whitespace-nowrap leading-5 font-medium text-foreground">
                                    {formatBRL(c.amount)}
                                  </span>
                                </label>
                              </li>
                            ))}
                          </ul>
                        </div>
                      ) : null}

                      {openOnlyCharges.length > 0 ? (
                        <div className="mt-2">
                          <div className="text-xs font-medium uppercase tracking-wide text-amber-700 dark:text-amber-300">
                            Cobranças em aberto
                          </div>
                          <ul className="mt-1 space-y-0.5 text-sm text-muted-foreground">
                            {openOnlyCharges.map((c) => (
                              <li key={c.id}>
                                <label className={`${payRowCls} justify-between`}>
                                  <span className="flex min-w-0 items-center gap-2.5">
                                    {canPay ? (
                                      <Checkbox
                                        className="h-5 w-5 shrink-0"
                                        aria-label={`Selecionar ${c.description} para baixa`}
                                        checked={isPaySel(member.id, `charge:${c.id}`)}
                                        onCheckedChange={() =>
                                          togglePay(member.id, `charge:${c.id}`)
                                        }
                                      />
                                    ) : null}
                                    <span className="mr-1 leading-5">🟡</span>
                                    <span className="min-w-0 leading-5">
                                      <span className="text-foreground">{c.description}</span>
                                      <span className="block text-xs sm:ml-1 sm:inline">
                                        venc. {formatDateBR(c.dueDate)}
                                      </span>
                                    </span>
                                  </span>
                                  <span className="shrink-0 whitespace-nowrap leading-5 font-medium text-foreground">
                                    {formatBRL(c.amount)}
                                  </span>
                                </label>
                              </li>
                            ))}
                          </ul>
                        </div>
                      ) : null}

                      {hasOpen ? (
                        <div className="mt-2 space-y-0.5 text-sm">
                          {summary.total > 0 && chargesTotal > 0 ? (
                            <>
                              <div className="text-muted-foreground">
                                Mensalidades: {formatBRL(summary.total)}
                              </div>
                              <div className="text-muted-foreground">
                                Cobranças: {formatBRL(chargesTotal)}
                              </div>
                            </>
                          ) : null}
                          <div className="font-medium text-foreground">
                            💲 Total = {formatBRL(grandTotal)}
                          </div>
                        </div>
                      ) : null}

                      {hasOpen && canPay && (paySel[member.id]?.length ?? 0) > 0 ? (
                        <div className="mt-3 flex flex-col gap-2 rounded-md border border-border bg-muted/30 p-2.5 sm:flex-row sm:flex-wrap sm:items-end">
                          <div>
                            <Label
                              htmlFor={`paydate-${member.id}`}
                              className="mb-1 block text-xs text-muted-foreground"
                            >
                              Data do pagamento
                            </Label>
                            <Input
                              id={`paydate-${member.id}`}
                              type="date"
                              value={payDate}
                              onChange={(e) => setPayDate(e.target.value)}
                              className="h-9 w-full sm:w-40"
                            />
                          </div>
                          <Button
                            size="sm"
                            className="h-9 w-full sm:w-auto"
                            disabled={settle.isPending || !payDate}
                            onClick={() => settle.mutate(row)}
                          >
                            {payingMemberId === member.id ? (
                              <Loader2 className="mr-1.5 h-4 w-4 animate-spin" />
                            ) : (
                              <CheckCheck className="mr-1.5 h-4 w-4" />
                            )}
                            Dar baixa em {selectedFor(row).count}{" "}
                            {selectedFor(row).count === 1 ? "item" : "itens"} ·{" "}
                            {formatBRL(selectedFor(row).total)}
                          </Button>
                          <Button
                            size="sm"
                            variant="ghost"
                            className="h-9 w-full sm:w-auto"
                            disabled={settle.isPending}
                            onClick={() => setPaySel((prev) => ({ ...prev, [member.id]: [] }))}
                          >
                            Limpar
                          </Button>
                        </div>
                      ) : null}

                      {!hasOpen ? (
                        <p className="mt-1 text-sm text-muted-foreground">
                          Sem mensalidades ou cobranças em aberto neste ano.
                        </p>
                      ) : null}

                      {hasOpen ? (
                        <div className="mt-3">
                          <Label
                            htmlFor={`obs-${member.id}`}
                            className="mb-1 block text-xs text-muted-foreground"
                          >
                            Observação
                          </Label>
                          <Input
                            id={`obs-${member.id}`}
                            value={observations[member.id] ?? ""}
                            onChange={(e) =>
                              setObservations((prev) => ({
                                ...prev,
                                [member.id]: e.target.value,
                              }))
                            }
                            placeholder="Anotação para o relatório…"
                            className="h-9"
                          />
                        </div>
                      ) : null}
                    </div>

                    <div className="flex shrink-0 flex-wrap gap-2">
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        disabled={!hasOpen}
                        onClick={() => void copyMessage(row)}
                      >
                        <Copy className="mr-1.5 h-4 w-4" />
                        Copiar
                      </Button>
                      <Button
                        type="button"
                        size="sm"
                        disabled={!hasOpen}
                        onClick={() => openWhatsApp(row)}
                        title={
                          hasPhone
                            ? "Abrir WhatsApp com o telefone do cadastro"
                            : "Abrir WhatsApp sem número (escolha o contato)"
                        }
                      >
                        <MessageCircle className="mr-1.5 h-4 w-4" />
                        WhatsApp
                        {!hasPhone && hasOpen ? (
                          <span className="ml-1 text-xs opacity-70">s/ nº</span>
                        ) : null}
                      </Button>
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        disabled={!hasOpen || !hasEmail || sendEmail.isPending}
                        onClick={() => sendEmail.mutate(row)}
                        title={
                          hasEmail ? `Enviar para ${member.email}` : "Membro sem e-mail no cadastro"
                        }
                      >
                        <Mail className="mr-1.5 h-4 w-4" />
                        {sendingMemberId === member.id ? "Enviando…" : "E-mail"}
                      </Button>
                    </div>
                  </div>
                </Card>
              </li>
            );
          })}
        </ul>
      )}

      <Dialog open={reportOpen} onOpenChange={setReportOpen}>
        <DialogContent className="flex max-h-[90dvh] w-[calc(100vw-1.5rem)] max-w-lg flex-col overflow-y-auto p-4 sm:p-6">
          <DialogHeader>
            <DialogTitle>Relatório de atrasados</DialogTitle>
          </DialogHeader>
          <p className="text-xs text-muted-foreground">
            Inclui mensalidades e cobranças em atraso/em aberto da lista filtrada, com a linha de
            observação de cada membro.
          </p>
          <Textarea
            value={reportText}
            onChange={(e) => setReportText(e.target.value)}
            className="min-h-[50vh] flex-1 resize-y font-mono text-xs"
            aria-label="Texto do relatório"
          />
          <DialogFooter className="gap-2 sm:gap-0">
            <Button
              type="button"
              variant="outline"
              className="w-full sm:w-auto"
              onClick={() => setReportOpen(false)}
            >
              Fechar
            </Button>
            <Button type="button" className="w-full sm:w-auto" onClick={() => void copyReport()}>
              <Copy className="mr-1.5 h-4 w-4" />
              Copiar relatório
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {isMobile ? (
        <Sheet open={bulkOpen} onOpenChange={setBulkOpen}>
          <SheetContent
            side="bottom"
            className="flex max-h-[85vh] flex-col gap-3 rounded-t-2xl px-4 pb-4 pt-5"
          >
            <SheetHeader className="text-left">
              <SheetTitle>Enviar cobrança por e-mail</SheetTitle>
            </SheetHeader>
            <p className="text-sm text-muted-foreground">
              Marque quem recebe o lembrete dos valores em aberto desta lista.
            </p>
            {bulkPicker}
            <SheetFooter className="gap-2 sm:space-x-0">
              <Button
                type="button"
                className="w-full"
                disabled={bulkCount === 0 || sendBulkEmail.isPending}
                onClick={() => sendBulkEmail.mutate()}
              >
                <Mail className="mr-1.5 h-4 w-4" />
                {sendBulkEmail.isPending
                  ? "Enviando…"
                  : `Enviar ${bulkCount} e-mail${bulkCount === 1 ? "" : "s"}`}
              </Button>
            </SheetFooter>
          </SheetContent>
        </Sheet>
      ) : (
        <Dialog open={bulkOpen} onOpenChange={setBulkOpen}>
          <DialogContent className="flex max-h-[85dvh] flex-col sm:max-w-md">
            <DialogHeader>
              <DialogTitle>Enviar cobrança por e-mail</DialogTitle>
            </DialogHeader>
            <p className="text-sm text-muted-foreground">
              Marque quem recebe o lembrete dos valores em aberto desta lista.
            </p>
            {bulkPicker}
            <DialogFooter>
              <Button
                type="button"
                variant="outline"
                onClick={() => setBulkOpen(false)}
                disabled={sendBulkEmail.isPending}
              >
                Cancelar
              </Button>
              <Button
                type="button"
                disabled={bulkCount === 0 || sendBulkEmail.isPending}
                onClick={() => sendBulkEmail.mutate()}
              >
                <Mail className="mr-1.5 h-4 w-4" />
                {sendBulkEmail.isPending ? "Enviando…" : `Enviar ${bulkCount}`}
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
      )}
    </div>
  );
}
