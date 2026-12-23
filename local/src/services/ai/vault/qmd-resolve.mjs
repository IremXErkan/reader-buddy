// Resolve ESM-only QMD without loading its native model runtime in Express.
export function canResolveQmd() {
    try {
        import.meta.resolve('@tobilu/qmd');
        return true;
    } catch {
        return false;
    }
}
