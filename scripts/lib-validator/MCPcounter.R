#!/usr/bin/env Rscript
# Smoke test for the R `MCPcounter` package (human immune and stromal scores).
#
# No input files and no network. MCPcounter.estimate() downloads its marker
# table when `genes` is not given, thus the test passes a small table.
#
#   Rscript MCPcounter.R

if (!requireNamespace("MCPcounter", quietly = TRUE)) {
  cat("FAIL: package 'MCPcounter' is not installed\n")
  quit(save = "no", status = 1)
}

suppressPackageStartupMessages(library(MCPcounter))
cat(sprintf("MCPcounter version: %s\n", as.character(packageVersion("MCPcounter"))))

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

markers <- data.frame(
  "HUGO symbols" = c("CD3D", "CD3G", "CD5", "CD19", "CD79A", "MS4A1"),
  "Cell population" = rep(c("T cells", "B lineage"), each = 3),
  check.names = FALSE
)
# The log2 expression of S1 is high for T cells, and of S2 for B cells.
expr <- matrix(
  c(9, 8, 7, 1, 2, 3,
    1, 2, 3, 9, 8, 7),
  nrow = 6, dimnames = list(markers[["HUGO symbols"]], c("S1", "S2"))
)

run_test("a score is the mean of the markers", function() {
  res <- MCPcounter.estimate(expr, featuresType = "HUGO_symbols", genes = markers)
  stopifnot(identical(colnames(res), c("S1", "S2")))
  stopifnot(isTRUE(all.equal(unname(res["T cells", ]), c(8, 2))))
  stopifnot(isTRUE(all.equal(unname(res["B lineage", ]), c(2, 8))))
})

if (failures > 0L) {
  cat(sprintf("FAIL: %d test(s) failed\n", failures))
  quit(save = "no", status = 1)
}
cat("PASS: all MCPcounter smoke tests passed\n")
