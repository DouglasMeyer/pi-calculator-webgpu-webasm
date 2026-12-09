import { useCallback, useEffect, useState, type ChangeEvent } from 'react'
import init, { count_dots_in_circle } from './pkg/rust_crate'

function App() {
  const [numberOfDots, setNumberOfDots] = useState(10)
  const [dotsInCircle, setDotsInCircle] = useState(0)
  const [wasmReady, setWasmReady] = useState(false)

  const piEstimate = numberOfDots > 0 ? (4 * dotsInCircle) / numberOfDots : 0

  useEffect(() => {
    let cancelled = false

    init()
      .then(() => {
        if (!cancelled) {
          setWasmReady(true)
        }
      })
      .catch((error: unknown) => {
        console.error('Failed to initialize wasm module:', error)
      })

    return () => {
      cancelled = true
    }
  }, [])

  useEffect(() => {
    if (!wasmReady) return
    setDotsInCircle(count_dots_in_circle(numberOfDots))
  }, [wasmReady, numberOfDots])

  const changeNumberOfDots = useCallback((event: ChangeEvent<HTMLInputElement>) => {
    const nextValue = Number(event.target.value)
    setNumberOfDots(Number.isFinite(nextValue) && nextValue >= 0 ? nextValue : 0)
  }, [])

  return (
    <>
      {/* placeholder for WebGPU visualization */}
      <label>Dots in circle {dotsInCircle}</label>
      <label>PI estimate {piEstimate}</label>
      <label>
        Number of dots
        <input type="number" min={0} value={numberOfDots} onChange={changeNumberOfDots} />
      </label>
      {!wasmReady && <p>Loading WASM...</p>}
    </>
  )
}

export default App
