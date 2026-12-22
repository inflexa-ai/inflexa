#!/usr/bin/env Rscript
# Smoke test for the R `xCell` package (enrichment of 64 human cell types).
#
# No input files and no network. The signatures are in the package. xCell reads
# xCell.data from the search path, thus library(xCell) is necessary.
#
#   Rscript xCell.R

if (!requireNamespace("xCell", quietly = TRUE)) {
  cat("FAIL: package 'xCell' is not installed\n")
  quit(save = "no", status = 1)
}

suppressPackageStartupMessages(library(xCell))
cat(sprintf("xCell version: %s\n", as.character(packageVersion("xCell"))))

failures <- 0L
run_test <- function(name, fn) {
  result <- tryCatch({
    fn()
    "ok"
  }, error = function(e) conditionMessage(e))
  if (identical(result, "ok")) {
    cat(sprintf("  ok   %s\n", name))
  } else {
    failures <<- failures + 1L
    cat(sprintf("  FAIL %s: %s\n", name, result))
  }
}

set.seed(1)
genes <- xCell.data$genes
expr <- matrix(rexp(length(genes) * 6, 1 / 50), length(genes),
               dimnames = list(genes, paste0("S", 1:6)))
b_sets <- xCell.data$signatures[grep("^B-cells%", names(xCell.data$signatures))]
b_genes <- intersect(unique(unlist(GSEABase::geneIds(b_sets))), genes)
expr[b_genes, "S1"] <- expr[b_genes, "S1"] + 5000

run_test("xCellAnalysis scores 64 cell types and 3 summary rows", function() {
  invisible(capture.output(res <- suppressMessages(xCellAnalysis(expr))))
  stopifnot(identical(dim(res), c(67L, 6L)))
  stopifnot(all(is.finite(res)), all(res >= 0))
  stopifnot(names(which.max(res["B-cells", ])) == "S1")
})

if (failures > 0L) {
  cat(sprintf("FAIL: %d test(s) failed\n", failures))
  quit(save = "no", status = 1)
}
cat("PASS: all xCell smoke tests passed\n")
