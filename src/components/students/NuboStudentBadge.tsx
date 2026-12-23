import { Badge } from "@/components/ui/badge";
import { cn } from "@/lib/utils";

/** Texto para tabelas e exportações. */
export const nuboStudentLabel = (isNubo: boolean | undefined) =>
  isNubo === undefined ? "—" : isNubo ? "Sim" : "Não";

/** Etiqueta para listas compactas. Sem informação, não mostra nada. */
export function NuboStudentBadge({ isNubo, className }: { isNubo: boolean | undefined; className?: string }) {
  if (isNubo === undefined) return null;
  return (
    <Badge
      variant="outline"
      className={cn(
        "shrink-0 whitespace-nowrap px-1.5 py-0 text-[10px]",
        isNubo ? "border-primary/30 bg-primary/10 text-primary" : "text-muted-foreground",
        className,
      )}
    >
      {isNubo ? "Aluno Nubo" : "Não é aluno Nubo"}
    </Badge>
  );
}
