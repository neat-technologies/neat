// One handler served under several methods, exported by name (neat#2368).
async function answer(request: Request): Promise<Response> {
  return new Response(request.method)
}

export { answer as GET, answer as POST }
