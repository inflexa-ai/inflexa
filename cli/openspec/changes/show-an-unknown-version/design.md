# Design

The scheme is a constant text beside `splitHash`, the one place that reads the scheme of a stored hash. The JSON keeps the stored hash, because a client needs the scheme to know the case, and a second field would say the same thing.
