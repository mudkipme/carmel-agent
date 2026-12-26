/**
 * The desktop app runs this server for one person. It passes requests in
 * itself, so the server neither listens for connections nor needs a sign-in.
 */
export const isDesktop = () => process.env.CARMEL_DESKTOP === "1";
