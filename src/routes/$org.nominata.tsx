import { createFileRoute } from "@tanstack/react-router";
import { useQuery } from "@tanstack/react-query";
import { useMemo, useState } from "react";
import { Loader2, Search, UserRound, Users, X } from "lucide-react";
import { LobbyBackLink, usePublicLobby } from "@/context/PublicLobbyContext";
import { ThemeToggle } from "@/components/ThemeToggle";
import { Card } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { TermSelect } from "@/components/TermSelect";
import {
  getPublicNominata,
  type PublicNominataCommissionRole,
  type PublicNominataPosition,
} from "@/lib/public-conference.functions";
import { chapterFoundedAt, currentTerm, termLabel, termOptions } from "@/lib/terms";

export const Route = createFileRoute("/$org/nominata")({
  ssr: false,
  head: () => ({
    meta: [{ title: "Nominata — Templo Virtual" }],
  }),
  component: PublicNominataPage,
});

const ROLE_LABEL: Record<string, string> = {
  presidente: "Presidente",
  vice: "Vice",
  membro: "Membro",
  auxiliar_senior: "Auxiliar Sênior",
};
const ROLE_RANK: Record<string, number> = {
  presidente: 0,
  vice: 1,
  membro: 2,
  auxiliar_senior: 3,
};

const SECTIONS = [
  { id: "ritualisticos", label: "Cargos ritualísticos" },
  { id: "conselho", label: "Conselho" },
  { id: "outros", label: "Outros cargos" },
] as const;

/** Quantos cargos ritualísticos aparecem em destaque no topo. */
const FEATURED_COUNT = 3;

function normalizeSearch(value: string) {
  return value.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase().trim();
}

function initialsOf(name: string) {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return "?";
  const first = parts[0][0] ?? "";
  const last = parts.length > 1 ? (parts[parts.length - 1][0] ?? "") : "";
  return (first + last).toUpperCase();
}

type Seat = {
  position: PublicNominataPosition;
  names: string[];
};

function Avatar({
  name,
  accent,
  size = "md",
}: {
  name: string;
  accent: string;
  size?: "md" | "lg";
}) {
  const dims = size === "lg" ? "h-14 w-14 text-lg" : "h-10 w-10 text-sm";
  return (
    <span
      aria-hidden
      className={`flex shrink-0 items-center justify-center rounded-full font-semibold ${dims}`}
      style={{ backgroundColor: `${accent}1f`, color: accent }}
    >
      {initialsOf(name)}
    </span>
  );
}

function PersonTile({ seat, accent }: { seat: Seat; accent: string }) {
  const vacant = seat.names.length === 0;
  return (
    <li className="flex min-w-0 items-center gap-3 rounded-xl border border-border bg-card px-3 py-2.5">
      {vacant ? (
        <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full border border-dashed border-border text-muted-foreground">
          <UserRound className="h-4 w-4" />
        </span>
      ) : (
        <Avatar name={seat.names[0]} accent={accent} />
      )}
      <div className="min-w-0">
        <div className="truncate text-xs font-medium uppercase tracking-wide text-muted-foreground">
          {seat.position.label}
        </div>
        {vacant ? (
          <div className="text-sm italic text-muted-foreground">Vago</div>
        ) : (
          seat.names.map((n) => (
            <div key={n} className="truncate text-[15px] font-semibold leading-tight">
              {n}
            </div>
          ))
        )}
      </div>
    </li>
  );
}

function PublicNominataPage() {
  const { token } = usePublicLobby();
  const [term, setTerm] = useState(currentTerm());
  const [search, setSearch] = useState("");
  const [showVacant, setShowVacant] = useState(false);

  const { data, isLoading, error } = useQuery({
    queryKey: ["public-nominata", token, term.year, term.semester],
    queryFn: () =>
      getPublicNominata({
        data: { token, year: term.year, semester: term.semester },
      }),
    enabled: Boolean(token),
    retry: false,
  });

  const terms = useMemo(
    () =>
      termOptions({
        foundedAt: chapterFoundedAt({
          settings: { founded_at: data?.chapter.founded_at ?? undefined },
        }),
        futureYears: 1,
      }),
    [data?.chapter.founded_at],
  );

  const q = normalizeSearch(search);

  const seats = useMemo((): Seat[] => {
    const byPosition = new Map<number, string[]>();
    for (const row of data?.assignments ?? []) {
      const list = byPosition.get(row.position_id) ?? [];
      list.push(row.member_name);
      byPosition.set(row.position_id, list);
    }
    return (data?.positions ?? [])
      .filter((p) => p.role_group !== "comissoes")
      .slice()
      .sort((a, b) => a.sort_order - b.sort_order)
      .map((position) => ({ position, names: byPosition.get(position.id) ?? [] }));
  }, [data?.positions, data?.assignments]);

  const matches = (seat: Seat) =>
    !q ||
    normalizeSearch(seat.position.label).includes(q) ||
    seat.names.some((n) => normalizeSearch(n).includes(q));

  const filledCount = seats.filter((s) => s.names.length > 0).length;
  const vacantCount = seats.length - filledCount;

  // Destaque: primeiros cargos ritualísticos ocupados (sem busca ativa).
  const featured = q
    ? []
    : seats
        .filter((s) => (s.position.role_group ?? "ritualisticos") === "ritualisticos")
        .filter((s) => s.names.length > 0)
        .slice(0, FEATURED_COUNT);
  const featuredIds = new Set(featured.map((s) => s.position.id));

  const hasGrouped = seats.some((s) => s.position.role_group != null);
  const sectionSeats = (id: (typeof SECTIONS)[number]["id"]) =>
    seats
      .filter((s) => !featuredIds.has(s.position.id))
      .filter((s) =>
        !hasGrouped
          ? id === "ritualisticos"
          : id === "outros"
            ? s.position.role_group == null
            : s.position.role_group === id,
      )
      .filter(matches)
      .filter((s) => showVacant || q || s.names.length > 0);

  const commissions = useMemo(() => {
    const map = new Map<string, PublicNominataCommissionRole[]>();
    for (const row of data?.commission_roles ?? []) {
      const list = map.get(row.commission_label) ?? [];
      list.push(row);
      map.set(row.commission_label, list);
    }
    return [...map.entries()]
      .map(([label, rows]) => ({
        label,
        rows: rows
          .slice()
          .sort(
            (a, b) =>
              (ROLE_RANK[a.role] ?? 9) - (ROLE_RANK[b.role] ?? 9) ||
              a.member_name.localeCompare(b.member_name, "pt-BR"),
          ),
      }))
      .sort((a, b) => a.label.localeCompare(b.label, "pt-BR"));
  }, [data?.commission_roles]);

  const visibleCommissions = commissions
    .map((c) =>
      !q || normalizeSearch(c.label).includes(q)
        ? c
        : { ...c, rows: c.rows.filter((r) => normalizeSearch(r.member_name).includes(q)) },
    )
    .filter((c) => c.rows.length > 0);

  const chapter = data?.chapter;
  const accent = chapter?.primary_color || "#9E1B32";

  if (!token || error) {
    return (
      <div className="flex min-h-svh items-center justify-center bg-background px-4">
        <Card className="max-w-md p-8 text-center">
          <h1 className="text-lg font-semibold">Link indisponível</h1>
          <p className="mt-2 text-sm text-muted-foreground">
            Esta nominata pública é inválida ou foi revogada.
          </p>
        </Card>
      </div>
    );
  }

  const sectionBlocks = SECTIONS.map((s) => ({ ...s, seats: sectionSeats(s.id) })).filter(
    (s) => s.seats.length > 0,
  );
  const nothingFound = Boolean(q) && sectionBlocks.length === 0 && visibleCommissions.length === 0;

  return (
    <div className="min-h-svh bg-background">
      <header
        className="relative overflow-hidden border-b border-border"
        style={{ borderTop: `4px solid ${accent}` }}
      >
        <div
          aria-hidden
          className="pointer-events-none absolute inset-0 opacity-[0.07]"
          style={{
            background: `radial-gradient(120% 140% at 0% 0%, ${accent} 0%, transparent 60%)`,
          }}
        />
        <div className="relative mx-auto max-w-6xl px-4 pb-6 pt-5 sm:px-6 sm:pb-8 sm:pt-7">
          <div className="flex items-start justify-between gap-3">
            <LobbyBackLink />
            <ThemeToggle className="h-9 w-9 shrink-0" />
          </div>
          <p
            className="text-xs font-semibold uppercase tracking-[0.14em]"
            style={{ color: accent }}
          >
            Nominata
          </p>
          <h1 className="mt-1 text-2xl font-bold leading-tight sm:text-4xl">
            {chapter
              ? `${chapter.name} nº ${chapter.number}`
              : isLoading
                ? "Carregando…"
                : "Nominata"}
          </h1>
          <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-sm text-muted-foreground">
            {chapter?.city ? <span>{chapter.city}</span> : null}
            {chapter?.city ? <span aria-hidden>·</span> : null}
            <span>{termLabel(term.year, term.semester)}</span>
            {!isLoading && seats.length > 0 ? (
              <>
                <span aria-hidden>·</span>
                <span>
                  {filledCount} de {seats.length} cargos ocupados
                </span>
              </>
            ) : null}
          </div>
        </div>
      </header>

      <div className="sticky top-0 z-10 border-b border-border bg-background/90 backdrop-blur">
        <div className="mx-auto flex max-w-6xl flex-col gap-2 px-4 py-3 sm:flex-row sm:items-center sm:px-6">
          <div className="relative min-w-0 flex-1">
            <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
            <Input
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Buscar membro, cargo ou comissão…"
              aria-label="Buscar membro, cargo ou comissão"
              className="h-10 pl-9 pr-9"
            />
            {search ? (
              <button
                type="button"
                className="absolute right-1.5 top-1/2 flex h-8 w-8 -translate-y-1/2 items-center justify-center rounded text-muted-foreground hover:text-foreground"
                aria-label="Limpar busca"
                onClick={() => setSearch("")}
              >
                <X className="h-4 w-4" />
              </button>
            ) : null}
          </div>
          <TermSelect value={term} terms={terms} onChange={setTerm} />
        </div>
      </div>

      <main className="mx-auto max-w-6xl space-y-8 px-4 py-6 sm:px-6 sm:py-8">
        {isLoading ? (
          <div className="flex items-center justify-center py-16 text-muted-foreground">
            <Loader2 className="mr-2 h-5 w-5 animate-spin" /> Carregando…
          </div>
        ) : seats.length === 0 && commissions.length === 0 ? (
          <Card className="p-10 text-center text-sm text-muted-foreground">
            Nenhuma nominata cadastrada nesta vigência.
          </Card>
        ) : nothingFound ? (
          <Card className="p-10 text-center text-sm text-muted-foreground">
            Nada encontrado para “{search.trim()}”.
          </Card>
        ) : (
          <>
            {featured.length > 0 ? (
              <section aria-label="Destaques">
                <ul className="grid grid-cols-1 gap-3 sm:grid-cols-3">
                  {featured.map((seat) => (
                    <li
                      key={seat.position.id}
                      className="flex items-center gap-4 rounded-2xl border p-4 sm:flex-col sm:p-6 sm:text-center"
                      style={{ borderColor: `${accent}40`, backgroundColor: `${accent}0d` }}
                    >
                      <Avatar name={seat.names[0]} accent={accent} size="lg" />
                      <div className="min-w-0">
                        <div
                          className="text-xs font-semibold uppercase tracking-wide"
                          style={{ color: accent }}
                        >
                          {seat.position.label}
                        </div>
                        {seat.names.map((n) => (
                          <div key={n} className="truncate text-lg font-bold leading-snug">
                            {n}
                          </div>
                        ))}
                      </div>
                    </li>
                  ))}
                </ul>
              </section>
            ) : null}

            {sectionBlocks.map((section) => (
              <section key={section.id} aria-labelledby={`sec-${section.id}`}>
                <div className="mb-3 flex items-baseline justify-between gap-3">
                  <h2 id={`sec-${section.id}`} className="text-base font-semibold sm:text-lg">
                    {hasGrouped ? section.label : "Cargos"}
                  </h2>
                  <span className="text-xs text-muted-foreground">{section.seats.length}</span>
                </div>
                <ul className="grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-3">
                  {section.seats.map((seat) => (
                    <PersonTile key={seat.position.id} seat={seat} accent={accent} />
                  ))}
                </ul>
              </section>
            ))}

            {!q && vacantCount > 0 ? (
              <div className="flex justify-center">
                <button
                  type="button"
                  onClick={() => setShowVacant((v) => !v)}
                  className="min-h-10 rounded-full border border-border px-4 text-sm text-muted-foreground hover:text-foreground"
                >
                  {showVacant ? "Ocultar cargos vagos" : `Mostrar cargos vagos (${vacantCount})`}
                </button>
              </div>
            ) : null}

            {visibleCommissions.length > 0 ? (
              <section aria-labelledby="sec-comissoes">
                <div className="mb-3 flex items-baseline justify-between gap-3">
                  <h2 id="sec-comissoes" className="text-base font-semibold sm:text-lg">
                    Comissões
                  </h2>
                  <span className="text-xs text-muted-foreground">{visibleCommissions.length}</span>
                </div>
                <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3">
                  {visibleCommissions.map((c) => (
                    <Card key={c.label} className="p-4">
                      <div className="mb-2 flex items-center gap-2">
                        <Users className="h-4 w-4" style={{ color: accent }} />
                        <h3 className="truncate font-semibold">{c.label}</h3>
                      </div>
                      <ul className="space-y-1.5">
                        {c.rows.map((r) => (
                          <li
                            key={r.id}
                            className="flex items-center justify-between gap-3 text-sm"
                          >
                            <span className="min-w-0 truncate">{r.member_name}</span>
                            <span
                              className={`shrink-0 rounded-full px-2 py-0.5 text-[11px] font-medium ${
                                r.role === "presidente" ? "" : "bg-muted text-muted-foreground"
                              }`}
                              style={
                                r.role === "presidente"
                                  ? { backgroundColor: `${accent}1f`, color: accent }
                                  : undefined
                              }
                            >
                              {ROLE_LABEL[r.role] ?? r.role}
                            </span>
                          </li>
                        ))}
                      </ul>
                    </Card>
                  ))}
                </div>
              </section>
            ) : null}
          </>
        )}
      </main>
    </div>
  );
}
