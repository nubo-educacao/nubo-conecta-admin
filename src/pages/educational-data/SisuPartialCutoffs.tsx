// NUB-RD-102: a equipe envia a nota de corte parcial do SiSU, confere e publica.
import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Loader2 } from "lucide-react";
import { toast } from "sonner";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { useActivePrograms } from "@/hooks/useEtlPipeline";
import {
  fetchPartialCollections,
  loadPartial,
  parsePartialCsv,
  publishPartial,
  REQUIRED_COLUMNS,
  withdrawPartial,
  type PartialLoadResult,
} from "@/services/sisuPartialService";

const formatDate = (iso: string) =>
  new Date(iso).toLocaleString("pt-BR", { timeZone: "America/Sao_Paulo", dateStyle: "short", timeStyle: "short" });
const count = (n: number) => n.toLocaleString("pt-BR");

export default function SisuPartialCutoffs() {
  const queryClient = useQueryClient();
  const { data: programs = [] } = useActivePrograms();
  const sisu = programs.filter((p) => p.type === "sisu");

  const [programId, setProgramId] = useState("");
  const [source, setSource] = useState("MEC (SiSU)");
  const [collectedAt, setCollectedAt] = useState("");
  const [file, setFile] = useState<File | null>(null);
  const [progress, setProgress] = useState(0);
  const [result, setResult] = useState<PartialLoadResult | null>(null);

  const collections = useQuery({
    queryKey: ["sisu-partial-collections", programId],
    queryFn: () => fetchPartialCollections(programId),
    enabled: !!programId,
  });
  const refresh = () => queryClient.invalidateQueries({ queryKey: ["sisu-partial-collections"] });
  const onError = (error: Error) => toast.error("Não foi possível concluir", { description: error.message });

  const load = useMutation({
    mutationFn: async () => {
      setProgress(0);
      const rows = parsePartialCsv(await file!.arrayBuffer());
      return loadPartial(
        { programId, source: source.trim(), collectedAt: new Date(collectedAt).toISOString(), rows },
        setProgress,
      );
    },
    onSuccess: setResult,
    onError,
  });
  const publish = useMutation({
    mutationFn: publishPartial,
    onSuccess: () => {
      toast.success("Notas parciais publicadas para os alunos");
      setResult(null);
      refresh();
    },
    onError,
  });
  const withdraw = useMutation({
    mutationFn: withdrawPartial,
    onSuccess: () => {
      toast.success("Coleta retirada do ar");
      refresh();
    },
    onError,
  });

  // Mudar qualquer campo descarta a conferência: ela vale só para o que foi enviado.
  const edit = <T,>(set: (value: T) => void) => (value: T) => {
    set(value);
    setResult(null);
  };
  const ready = !!programId && source.trim().length >= 2 && !!collectedAt && !!file;

  return (
    <div className="space-y-6">
      <Card>
        <CardHeader>
          <CardTitle className="text-base">Nota de corte parcial do SiSU</CardTitle>
          <CardDescription>
            Durante as inscrições, envie o arquivo do dia. O aluno vê a nota como parcial, com a fonte e o horário
            informados aqui. A nota definitiva continua vindo da Importação (ETL), e a parcial some quando ela entra.
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          <div className="grid gap-4 md:grid-cols-2">
            <div className="space-y-2">
              <Label htmlFor="partial-cycle">Ciclo</Label>
              <select
                id="partial-cycle"
                className="h-10 w-full rounded-md border border-input bg-background px-3 text-sm"
                value={programId}
                disabled={load.isPending}
                onChange={(e) => edit(setProgramId)(e.target.value)}
              >
                <option value="">Escolha um ciclo SiSU</option>
                {sisu.map((p) => (
                  <option key={p.id} value={p.id}>
                    SiSU {p.cycle_year}.{p.cycle_semester}
                  </option>
                ))}
              </select>
            </div>
            <div className="space-y-2">
              <Label htmlFor="partial-source">Fonte (o aluno vê)</Label>
              <Input id="partial-source" maxLength={80} value={source} disabled={load.isPending} onChange={(e) => edit(setSource)(e.target.value)} />
            </div>
            <div className="space-y-2">
              <Label htmlFor="partial-when">Data e hora da coleta</Label>
              <Input id="partial-when" type="datetime-local" value={collectedAt} disabled={load.isPending} onChange={(e) => edit(setCollectedAt)(e.target.value)} />
            </div>
            <div className="space-y-2">
              <Label htmlFor="partial-file">Arquivo CSV</Label>
              <Input id="partial-file" type="file" accept=".csv,text/csv" disabled={load.isPending} onChange={(e) => edit(setFile)(e.target.files?.[0] ?? null)} />
            </div>
          </div>
          <p className="text-xs text-muted-foreground">
            Colunas obrigatórias: {REQUIRED_COLUMNS.join(", ")}. Inclua também CO_IES e NO_CAMPUS: alguns códigos de curso
            se repetem em mais de um campus e, sem elas, essas linhas ficam de fora.
          </p>
          <Button disabled={!ready || load.isPending || !!result} onClick={() => load.mutate()}>
            {load.isPending && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
            {load.isPending ? `Conferindo… ${progress}%` : "Conferir arquivo"}
          </Button>

          {result && (
            <div role="status" className="space-y-3 rounded-lg border bg-muted/40 p-4 text-sm">
              <p className="font-medium">Conferência pronta. Nada foi publicado ainda.</p>
              <ul className="space-y-1">
                <li>Linhas no arquivo: {count(result.received)}</li>
                <li>Notas reconhecidas: {count(result.saved)}</li>
                <li>Sem nota no arquivo: {count(result.noScore)}</li>
                <li>Não encontradas no catálogo: {count(result.unmatched)}</li>
              </ul>
              {result.examples.length > 0 && (
                <div className="text-xs text-muted-foreground">
                  <p>Exemplos das que ficaram de fora:</p>
                  <ul className="list-disc pl-5">
                    {result.examples.map((r, i) => (
                      <li key={i}>
                        {[r.ies && `IES ${r.ies}`, r.campus, `curso ${r.course}`, r.shift, r.modality, `nota ${r.score}`].filter(Boolean).join(" · ")}
                      </li>
                    ))}
                  </ul>
                </div>
              )}
              <Button disabled={result.saved === 0 || publish.isPending} onClick={() => publish.mutate(result.collectionId)}>
                Publicar para os alunos
              </Button>
            </div>
          )}
        </CardContent>
      </Card>

      {programId && (
        <Card>
          <CardHeader>
            <CardTitle className="text-base">Coletas deste ciclo</CardTitle>
          </CardHeader>
          <CardContent>
            {collections.isError ? (
              <p className="text-sm text-destructive">Não foi possível carregar as coletas.</p>
            ) : collections.isLoading ? (
              <p className="text-sm text-muted-foreground">Carregando…</p>
            ) : !collections.data?.length ? (
              <p className="text-sm text-muted-foreground">Nenhuma coleta publicada neste ciclo.</p>
            ) : (
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>Coleta</TableHead>
                    <TableHead>Fonte</TableHead>
                    <TableHead>Linhas</TableHead>
                    <TableHead>Não encontradas</TableHead>
                    <TableHead>Situação</TableHead>
                    <TableHead />
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {collections.data.map((c) => (
                    <TableRow key={c.id}>
                      <TableCell>{formatDate(c.collected_at)}</TableCell>
                      <TableCell>{c.source}</TableCell>
                      <TableCell>{count(c.rows_received)}</TableCell>
                      <TableCell>{count(c.rows_unmatched)}</TableCell>
                      <TableCell>
                        <Badge variant={c.status === "published" ? "default" : "secondary"}>
                          {c.status === "published" ? "Publicada" : "Retirada"}
                        </Badge>
                      </TableCell>
                      <TableCell className="text-right">
                        {c.status === "published" && (
                          <Button
                            variant="outline"
                            size="sm"
                            disabled={withdraw.isPending}
                            onClick={() => {
                              if (window.confirm("Retirar esta coleta? Os alunos voltam a ver a anterior.")) withdraw.mutate(c.id);
                            }}
                          >
                            Retirar do ar
                          </Button>
                        )}
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            )}
          </CardContent>
        </Card>
      )}
    </div>
  );
}
