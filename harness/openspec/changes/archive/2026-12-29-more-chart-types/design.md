# Design

## Decisions

### 1. A node is a row of the table of the edges

An enrichment map needs the size and the color of a term. A second table for the nodes would be one more file of a view, with its own access decision, its own read, and its own reference in a report. A row with an empty `y` gives the same facts in one table, as an oncoprint names a sample with no alteration. A table of edges alone still draws.

### 2. The figure places the nodes and the points

The force layout and the jitter of the chart runtime read a random value. Then an agent describes a picture that the person does not see. The figure computes the places from the rows in their order. The cost grows with the square of the nodes, thus a network takes 300 nodes at most.

### 3. A chord diagram adds up its rows, and a network does not

A table of signals between cells has one row for each ligand and its receptor, and the figure of the field shows their sum. A table of interactions often lists each pair in both directions, thus a sum would count one interaction two times. The network takes the larger weight.

### 4. A link names its nodes by number

A name can look like a number or like an address of an image, and the chart runtime or an app then changes it. The number is the place of the node in the list of the nodes.

### 5. A name stays as its cell holds it

An app finds the rows of a mark by its name. Two names that differ only in a space or in an underscore are two nodes, two patients, or two lanes.

## Risks / Trade-offs

- [A name in a dense network can have no room] → It hides, and the hover names its node.
- [The limits of a waterfall plot are the ones of RECIST, in percent] → A change in fractions has no line, because both lines are outside of the plot.
