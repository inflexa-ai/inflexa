# Design

## Decisions

### 1. The names are the ones of the reports

`stacked-bar` and `normalized-bar` stay types of their own, and not settings of `bar`. Each needs a `group`, and neither takes `low`, `high`, or `tests`. One type with these rules would need a refusal for each pair of members.

### 2. The list is apart, and the schemas depend on it

`CHART_TYPES` is a list of names with no import. The types of a report are this list. The members of the view must hold each name of it, which the compiler checks. The other way, a list made from the members of the view, would let a report lose a type when somebody removes one from the view.

### 3. The second table is a member of the chart

`track` has the form of a tree of a heatmap: the path of the file and the names of its columns. `chartParts` is the one place that takes such members off the columns of a chart. A new member with a table does not compile until it is named there, and the access decision reads the files from the same place. Thus no path of a view stays outside of the decision.

### 4. What has rows

A part of a bar, a slice, and a polygon are marks with a list of rows, as a bar. The head of a lollipop and a variant are points. An oncoprint has no rows, as a heatmap: its tiles are pairs of a sample and a gene, and the classes of one pair draw as one item.

### 5. A share stays the share of the whole

When a person hides a part of a normalized bar, the other parts keep their shares. The shares come from the rows of the view. New shares would change numbers because of a color setting.

## Risks / Trade-offs

- [The input of the agent grows] → A column has a text only where its name does not say what it holds.
- [The other new types do not draw the limits of the axes, the hidden groups, and the look] → `leftOut` names these settings, as it does for a heatmap.
