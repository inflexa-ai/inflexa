# Makes the files of R for the tests, and the values that R itself gives for them.
#
#   docker build --tag data-reader-r images/data-reader/tests/r
#   docker run --rm --volume "$PWD/images/data-reader/tests/r:/out" data-reader-r
suppressPackageStartupMessages({ library(SeuratObject); library(SingleCellExperiment); library(Matrix) })
set.seed(1)
cells <- 120; genes <- 15
name <- paste0("cell", seq_len(cells))
counts <- matrix(rpois(cells * genes, 0.6), genes, cells, dimnames = list(c("CD3E", paste0("GENE", 2:genes)), name))
counts <- as(counts, "CsparseMatrix"); logs <- counts; logs@x <- log1p(counts@x)
about <- data.frame(
  cell_type = factor(sample(c("B cell", "T cell", "na\u00efve", NA), cells, TRUE)), score = rnorm(cells), n = c(NA, sample.int(9L, cells - 1L, TRUE)),
  flag = sample(c(TRUE, FALSE, NA), cells, TRUE), text = sample(c("a", "\u7d50\u679c", NA), cells, TRUE), row.names = name)
umap <- matrix(rnorm(2 * cells), cells, 2, dimnames = list(name, c("UMAP_1", "UMAP_2")))
half <- umap[rev(seq(1, cells, 2)), ]; colnames(half) <- c("HALF_1", "HALF_2")

seurat <- function(version, split = FALSE) {
  options(Seurat.object.assay.version = version)
  object <- CreateSeuratObject(counts, meta.data = about)
  object <- SetAssayData(object, layer = "data", new.data = logs)
  if (split) object[["RNA"]] <- split(object[["RNA"]], f = rep(c("one", "two"), length.out = cells))
  object[["umap"]] <- CreateDimReducObject(umap, key = "UMAP_", assay = "RNA")
  object[["half"]] <- suppressWarnings(CreateDimReducObject(half, key = "HALF_", assay = "RNA"))
  object
}
new <- seurat("v5"); old <- seurat("v3")
some <- old; other <- rev(seq(1, cells, 2))
some[["ADT"]] <- suppressWarnings(CreateAssay5Object(counts[, other], data = logs[, other])); DefaultAssay(some) <- "ADT"
scaled <- new; LayerData(scaled, layer = "scale.data") <- as.matrix(logs)[3:9, ]
dense <- new; LayerData(dense, layer = "data") <- as.matrix(logs); stopifnot(is.matrix(LayerData(dense, layer = "data")))
sce <- SingleCellExperiment(list(counts = counts, logcounts = logs), colData = DataFrame(about), rowData = DataFrame(symbol = paste0("SYM", seq_len(genes))), reducedDims = list(UMAP = umap))
bare <- SingleCellExperiment(list(counts = unname(as.matrix(counts))), colData = DataFrame(score = about$score), reducedDims = list(UMAP = unname(umap)))
storage.mode(assay(bare)) <- "integer"; rownames(bare) <- rownames(counts)
types <- data.frame(
  factor = factor(c("x", NA, "y")), text = c("a", NA, "\u00e9"), flag = c(TRUE, NA, FALSE), whole = c(1L, NA, -3L), number = c(0.1, NA, Inf), other = c(NaN, -Inf, 1e300),
  day = as.Date(c("2026-01-31", NA, "1969-12-31")), time = as.POSIXct(c("2026-01-31 12:00:00", NA, "1969-12-31 23:59:59"), tz = "UTC"))
types$large <- bit64::as.integer64(c("9007199254740993", NA, "-9223372036854775807")); types$long <- bit64::as.integer64(c("4", NA, "-5"))
types$list <- list(1, "b", NULL); types$unit <- as.difftime(c(1, 2, 3), units = "hours")
attr(types$list, "names") <- NULL
compiled <- compiler::cmpfun(function(x, y = 2) { for (i in seq_len(x)) y <- y + i; switch(y, a = 1, 2) })

save_as <- function(object, file, ...) saveRDS(object, file.path("/out", file), ...)
save_as(new, "seurat_v5.rds", compress = "xz"); save_as(old, "seurat_v3.rds", compress = "xz"); save_as(seurat("v5", TRUE), "seurat_split.rds", compress = "xz"); save_as(sce, "sce.rds", compress = "xz")
save_as(some, "seurat_some.rds", compress = "xz"); save_as(bare, "sce_bare.rds", compress = "xz")
save_as(scaled, "seurat_scaled.rds", compress = "xz"); save_as(dense, "seurat_dense.rds", compress = "xz")
save_as(types, "types.rds"); save_as(types, "types_bzip2.rds", compress = "bzip2"); save_as(types, "types_xz.rds", compress = "xz"); save_as(types, "types_plain.rds", compress = FALSE)
save_as(types, "types_version_2.rds", version = 2); save_as(types, "types_ascii.rds", ascii = TRUE)
save_as(about, "names.rds"); save_as(as.matrix(counts), "matrix.rds"); save_as(counts, "sparse.rds"); save_as(1:1e6, "sequence.rds")
save_as(lm(score ~ n, about), "model.rds"); save_as(list(compiled, compiled, quote(a + b), new.env(), globalenv(), as.name("s"), 1i), "language.rds")
save_as(list(as.raw(1:3), "after"), "raw.rds")
one <- 1; first <- types[1:2, 1:3]; second <- about[1:3, ]
save(one, first, second, file = "/out/tables.RData"); save(one, new, first, file = "/out/study.RData", compress = "xz"); save(new, old, file = "/out/two_studies.RData", compress = "xz")

text <- function(x) ifelse(is.na(x), "NA", as.character(x))
write.table(data.frame(cell = name, type = text(about$cell_type), score = sprintf("%.17g", about$score), n = text(about$n), flag = text(about$flag), text = text(about$text),
  umap_1 = sprintf("%.17g", umap[, 1]), umap_2 = sprintf("%.17g", umap[, 2]), half_1 = sprintf("%.17g", half[match(name, rownames(half)), 1]),
  first = sprintf("%.17g", logs[1, ]), last = sprintf("%.17g", logs[genes, ]), last_count = sprintf("%.17g", counts[genes, ])), "/out/truth.tsv", sep = "\t", quote = FALSE, row.names = FALSE)
writeLines(capture.output(print(sessionInfo())), "/out/session.txt")
