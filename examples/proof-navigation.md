# Orbits and invariance

> [!def] Orbit
> For a map $f:X\to X$, the forward orbit $O(x)$ is the set of iterates $f^n(x)$ with $n\geq 0$.

^def-orbit

> [!lem] Forward invariance
> The forward image of an orbit is contained in the orbit.

^lem-invariant

> [!proof]
> By [[#^def-orbit]], applying $f$ to $f^n(x)$ gives $f^{n+1}(x)$.

> [!thm] Finite orbit
> Every finite forward orbit is forward invariant and compact in any topology on $X$.

^thm-orbit

> [!proof] [[#^thm-orbit]]
> Forward invariance follows from [[#^lem-invariant]]. Choose one member of an open cover for each point. This gives a finite subcover.

> [!proof] [[#^thm-orbit]]
> Use [[#^def-orbit]] directly for invariance. A finite union of compact singletons is compact.

The **finite orbit** statement [[#^thm-orbit]] concerns $O(x)$.
