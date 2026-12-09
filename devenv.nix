{ pkgs, lib, config, inputs, ... }:

{
  # 1. Enable Rust with the WebAssembly compilation target
  languages.rust = {
    enable = true;
    channel = "stable";
    targets = [ "wasm32-unknown-unknown" ];
    components = [ "rustc" "cargo" "clippy" "rustfmt" "rust-analyzer" "rust-std" ];
  };

  # 2. Enable JavaScript / Node.js for React
  languages.javascript = {
    enable = true;
    npm.enable = true;
    # Optional: pnpm.enable = true; or yarn.enable = true;
  };

  # 3. Include Wasm packaging & optimization tools
  packages = with pkgs; [
    wasm-pack
    wasm-bindgen-cli
    binaryen # Provides wasm-opt
  ];

  # 4. Optional: Define helper scripts for building and dev servers
  scripts.build-wasm.exec = ''
    wasm-pack build ./rust-crate --target web --out-dir ../frontend/src/pkg
  '';

  processes.frontend.exec = ''
    cd frontend && npm run dev
  '';
}

