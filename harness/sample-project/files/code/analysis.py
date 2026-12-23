import pandas as pd

table = pd.read_parquet("tables/differential.parquet")
print(table.head(10))
