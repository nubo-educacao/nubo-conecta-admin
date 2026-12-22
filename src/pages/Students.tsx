
import { useState, useRef } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Loader2, Download } from "lucide-react";
import { Button } from "@/components/ui/button";
import { StudentTable } from "@/components/students/StudentTable";
import { StudentDetailsModal } from "@/components/students/StudentDetailsModal";
import { StudentActivityModal } from "@/components/students/StudentActivityModal";
import { StudentFilterModal } from "@/components/students/StudentFilterModal";
import { StudentStats } from "@/components/students/StudentStats";
import { getStudents, getStudentStats, StudentProfile, importNuboStudents, StudentFilters } from "@/services/studentsService";
import { parseNuboStudentsCsv, summarizeLines } from "@/lib/nuboStudentsCsv";
import { toast } from "sonner";
import { Filter } from "lucide-react";
import { useStudentFilters } from "@/hooks/useStudentFilters";
import { StudentExportButton } from "@/components/students/StudentExportButton";

export default function Students() {
    const [selectedStudent, setSelectedStudent] = useState<StudentProfile | null>(null);
    const [isDialogOpen, setIsDialogOpen] = useState(false);

    const [activityStudent, setActivityStudent] = useState<StudentProfile | null>(null);

    // Filter State
    const [isFilterOpen, setIsFilterOpen] = useState(false);
    const { filters, setFilters, clearFilters } = useStudentFilters("students-filters");

    const fileInputRef = useRef<HTMLInputElement>(null);
    const queryClient = useQueryClient();

    const [page, setPage] = useState(0);
    const [sortBy, setSortBy] = useState("created_at");
    const [sortOrder, setSortOrder] = useState("desc");
    const pageSize = 20;

    const { data, isLoading, isError, refetch, isFetching } = useQuery({
        queryKey: ["students", page, pageSize, filters, sortBy, sortOrder],
        queryFn: () => getStudents({ page, pageSize, filters, sortBy, sortOrder }),
        placeholderData: (previousData) => previousData,
    });

    const { data: stats, isLoading: isLoadingStats } = useQuery({
        queryKey: ["studentStats", filters],
        queryFn: () => getStudentStats(filters),
    });

    const students = data?.data || [];
    const totalCount = data?.count || 0;
    const totalPages = Math.ceil(totalCount / pageSize);

    const handleSort = (field: string) => {
        if (sortBy === field) {
            setSortOrder(sortOrder === "asc" ? "desc" : "asc");
        } else {
            setSortBy(field);
            setSortOrder("asc");
        }
        setPage(0);
    };

    const handleImportClick = () => {
        fileInputRef.current?.click();
    };

    const handleApplyFilters = (newFilters: StudentFilters) => {
        setFilters(newFilters);
        setPage(0); // Reset to first page on filter change
    };

    const handleClearFilters = () => {
        clearFilters();
        setPage(0);
    };

    const handleFileUpload = async (event: React.ChangeEvent<HTMLInputElement>) => {
        const input = event.target;
        const file = input.files?.[0];
        if (!file) return;

        const id = "import-toast";
        toast.loading("Importando alunos...", { id });
        try {
            const { rows, unreadableLines } = parseNuboStudentsCsv(await file.text());
            const result = await importNuboStudents(rows);

            const warnings = [
                result.rejected_lines.length > 0 &&
                    `Telefone ausente ou inválido, não importado. Linhas: ${summarizeLines(result.rejected_lines)}.`,
                unreadableLines.length > 0 &&
                    `Algum dado não foi reconhecido e ficou de fora. Linhas: ${summarizeLines(unreadableLines)}.`,
                result.ambiguous_phones > 0 &&
                    `Telefones repetidos com pessoas diferentes, sem dados para o cadastro: ${result.ambiguous_phones}.`,
            ].filter(Boolean);
            const summary = `Novos na lista: ${result.imported_whitelist_entries}. Já estavam: ${result.already_listed}. ` +
                `Com dados para o cadastro: ${result.entries_with_data}. Perfis marcados agora: ${result.updated_existing_profiles}.`;

            if (warnings.length > 0) {
                // Fica na tela até a pessoa fechar: ela precisa anotar as linhas.
                toast.warning("Importação concluída com avisos", {
                    id, description: [summary, ...warnings].join(" "), duration: Infinity, closeButton: true,
                });
            } else {
                toast.success("Importação concluída", { id, description: summary });
            }
            queryClient.invalidateQueries({ queryKey: ["students"] });
            queryClient.invalidateQueries({ queryKey: ["studentStats"] });
        } catch (error) {
            // Erro de leitura do arquivo tem texto próprio; o do banco não vai para a tela.
            const isFileError = error instanceof Error && !("code" in error);
            console.error("Falha ao importar alunos Nubo");
            toast.error(isFileError ? error.message : "Não foi possível importar os alunos. Tente novamente.", { id });
        } finally {
            input.value = "";
        }
    };

    const handleViewDetails = (student: StudentProfile) => {
        setSelectedStudent(student);
        setIsDialogOpen(true);
    };

    if (isLoading) {
        return (
            <div className="flex h-[400px] items-center justify-center">
                <Loader2 className="h-8 w-8 animate-spin text-primary" />
            </div>
        );
    }

    return (
        <div className="container mx-auto space-y-8 p-6">
            <div className="flex items-center justify-between">
                <div>
                    <h1 className="text-3xl font-bold tracking-tight">Estudantes</h1>
                    <p className="text-muted-foreground">
                        Gerencie e visualize os estudantes cadastrados na plataforma.
                    </p>
                </div>
                <div className="flex gap-2">
                    <input
                        type="file"
                        ref={fileInputRef}
                        onChange={handleFileUpload}
                        className="hidden"
                        accept=".csv"
                    />
                    <Button onClick={handleImportClick} className="gap-2">
                        <Download className="h-4 w-4" />
                        Importar alunos Nubo
                    </Button>
                </div>
            </div>

            <StudentStats stats={stats} isLoading={isLoadingStats} />

            <div className="space-y-4">
                <div className="flex items-center justify-between">
                    <h2 className="text-xl font-semibold">Listagem de Estudantes</h2>
                    <div className="flex gap-2">
                        <StudentExportButton filters={filters} />
                        <Button
                            variant="outline"
                            size="sm"
                            className="gap-2"
                            onClick={() => setIsFilterOpen(true)}
                        >
                            <Filter className="h-4 w-4" />
                            Filtrar
                        </Button>
                    </div>
                </div>
                {isError ? (
                    <div role="alert" className="space-y-3 rounded-lg border p-4">
                        <p>Não foi possível carregar os estudantes. Tente novamente.</p>
                        <Button variant="outline" disabled={isFetching} onClick={() => refetch()}>Tentar novamente</Button>
                    </div>
                ) : <StudentTable
                    students={students}
                    onViewDetails={handleViewDetails}
                    onViewActivity={setActivityStudent}
                    sortBy={sortBy}
                    sortOrder={sortOrder}
                    onSort={handleSort}
                />}
            </div>

            <div className="flex items-center justify-end space-x-2 py-4">
                <Button
                    variant="outline"
                    size="sm"
                    onClick={() => setPage((p) => Math.max(0, p - 1))}
                    disabled={isError || isFetching || page === 0}
                >
                    Anterior
                </Button>
                <div className="text-sm text-muted-foreground">
                    {isError ? "Listagem indisponível" : `Página ${page + 1} de ${totalPages || 1}`}
                </div>
                <Button
                    variant="outline"
                    size="sm"
                    onClick={() => setPage((p) => Math.min(totalPages - 1, p + 1))}
                    disabled={isError || isFetching || page >= totalPages - 1}
                >
                    Próxima
                </Button>
            </div>

            <StudentDetailsModal
                isOpen={isDialogOpen}
                onOpenChange={setIsDialogOpen}
                studentId={selectedStudent?.id ?? null}
                studentName={selectedStudent?.full_name}
                onViewActivity={() => { setIsDialogOpen(false); setActivityStudent(selectedStudent); }}
            />

            <StudentActivityModal
                isOpen={activityStudent !== null}
                onOpenChange={open => { if (!open) setActivityStudent(null); }}
                studentId={activityStudent?.id ?? null}
                studentName={activityStudent?.full_name}
                onViewProfile={() => { setSelectedStudent(activityStudent); setActivityStudent(null); setIsDialogOpen(true); }}
            />

            <StudentFilterModal
                open={isFilterOpen}
                onOpenChange={setIsFilterOpen}
                filters={filters}
                onApplyFilters={handleApplyFilters}
                onClearFilters={handleClearFilters}
            />
        </div>
    );
}
