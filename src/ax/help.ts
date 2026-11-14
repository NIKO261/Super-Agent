/** Compressed grammar. This string is the agent's entire Ax manual, so keep it short. */
export const AX_HELP = `ls [glob]
tree [path] [depth]
cat path [a:b]
rg pat [glob]
stat path
cd path | pwd
mkdir path | rm path | mv a b | cp a b
write path
<lines>
.
rp path
<old>
~
<new>
.
ps <powershell>`
