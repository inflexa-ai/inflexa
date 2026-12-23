counts <- read.delim("tables/bulk_counts.tsv.gz", row.names = 1)
barplot(colSums(counts))
