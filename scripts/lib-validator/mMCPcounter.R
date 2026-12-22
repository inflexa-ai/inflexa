#!/usr/bin/env Rscript
# Smoke test for the R `mMCPcounter` package (mouse immune and stromal scores).
#
# No input files and no network. The signatures are in the package.
#
#   Rscript mMCPcounter.R

if (!requireNamespace("mMCPcounter", quietly = TRUE)) {
  cat("FAIL: package 'mMCPcounter' is not installed\n")
  quit(save = "no", status = 1)
}

suppressPackageStartupMessages(library(mMCPcounter))
cat(sprintf("mMCPcounter version: %s\n", as.character(packageVersion("mMCPcounter"))))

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

data("mMCPcounter_signatures_GCRm39", package = "mMCPcounter")
signatures <- mMCPcounter_signatures_GCRm39
genes <- unique(signatures$Gene.Symbol)
t_genes <- unique(signatures$Gene.Symbol[signatures$Denomination == "T cells"])
expr <- matrix(2, length(genes), 2, dimnames = list(genes, c("S1", "S2")))
expr[t_genes, "S1"] <- 9

run_test("the T cell score follows the T cell markers", function() {
  res <- mMCPcounter.estimate(expr)
  stopifnot(is.data.frame(res), identical(colnames(res), c("S1", "S2")))
  stopifnot(res["T cells", "S1"] == 9, res["T cells", "S2"] == 2)
  stopifnot(res["Fibroblasts", "S1"] == 2)
})

run_test("human symbols stop with an error", function() {
  human <- expr
  rownames(human) <- toupper(rownames(human))
  msg <- tryCatch({ mMCPcounter.estimate(human); "" }, error = conditionMessage)
  stopifnot(grepl("No signature found", msg, fixed = TRUE))
})

if (failures > 0L) {
  cat(sprintf("FAIL: %d test(s) failed\n", failures))
  quit(save = "no", status = 1)
}
cat("PASS: all mMCPcounter smoke tests passed\n")
