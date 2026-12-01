// Installs the Git hooks when Husky is present. A production install omits devDependencies,
// so a missing Husky is not an error, on any shell.
try {
  const { default: husky } = await import("husky");
  const message = husky();
  if (message) console.log(message);
} catch (error) {
  if (error?.code !== "ERR_MODULE_NOT_FOUND") throw error;
}
