/** Which files of an analysis are no result: a person opens a result, and a step or a chat works with each other file. */

/** The extensions, in lower case, of the scripts, the notebooks, the logs, and the working files. */
export const NOT_A_RESULT_EXTENSIONS: readonly string[] = [
    // Analysis code and workflows
    ...["py", "r", "jl", "m", "pl", "pm", "t", "awk", "do", "sas", "pro", "mod", "f", "f90", "sql", "gp"],
    ...["sh", "bash", "zsh", "sbatch", "slurm", "smk", "nf", "wdl", "cwl", "groovy", "mk", "j2", "jinja"],
    // Notebooks and their sources
    ...["ipynb", "rmd", "qmd"],
    // Other code
    ...["c", "h", "cpp", "cc", "hpp", "cs", "rs", "go", "java", "kt", "kts", "scala", "swift", "rb", "php", "lua", "v"],
    ...["js", "mjs", "cjs", "jsx", "ts", "mts", "cts", "tsx", "css", "scss", "less", "diff", "patch"],
    // Logs and working files
    ...["log", "out", "txt", "json", "xml", "yaml", "yml", "toml", "ini", "cfg"],
];

/** The whole names, in lower case, of the scripts and the working files that no extension tells. */
export const NOT_A_RESULT_NAMES: readonly string[] = ["makefile", "snakefile", "dockerfile", "containerfile", ".env", "nextflow.config"];
