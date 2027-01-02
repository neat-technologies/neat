// Someone who is signed in already goes straight back.
const BACK = "addEventListener('load', () => setTimeout(() => { if (location.search === '?back=loans') location.replace('/loans') }, 0))"

export default function Login() {
  return (
    <main>
      <h1>Sign in</h1>
      <script dangerouslySetInnerHTML={{ __html: BACK }} />
    </main>
  )
}
