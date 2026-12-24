# Build all flavors:
#   docker buildx bake -f docker-bake.hcl all
# Build and tag the default:
#   docker buildx bake -f docker-bake.hcl minimal   # also tags :latest and :$VERSION
# Publish to GHCR (needs write:packages on the token + docker login ghcr.io):
#   IMAGE=ghcr.io/samooth/opencodegram-opencode docker buildx bake -f docker-bake.hcl --push minimal
#   IMAGE=ghcr.io/samooth/opencodegram-opencode docker buildx bake -f docker-bake.hcl --push all

variable "OPENCODE_VERSION" { default = "2.6.7" }
variable "ZIG_VERSION" { default = "0.16.0" }
variable "ZIG_VERSION_ALT" { default = "0.17.0" }
variable "ZLS_VERSION" { default = "0.16.0" }
variable "ZLS_VERSION_ALT" { default = "0.17.0" }
variable "GO_VERSION" { default = "1.25.6" }
variable "RUST_VERSION" { default = "1.100.1" }
variable "ENABLE_BROWSE" { default = "0" }
variable "PLAYWRIGHT_MCP_VERSION" { default = "0.0.85" }

variable "IMAGE" { default = "opencodegram-opencode" }
# Release version baked into image tags (keep in sync with package.json).
variable "VERSION" { default = "0.8.9" }

group "default" { targets = ["minimal"] }
group "all" { targets = ["minimal", "webdev", "zig", "go", "rust", "full"] }

target "_common" {
  context = "."
  dockerfile = "Dockerfile.opencode"
  args = {
    OPENCODE_VERSION = OPENCODE_VERSION
    ZIG_VERSION = ZIG_VERSION
    ZIG_VERSION_ALT = ZIG_VERSION_ALT
    ZLS_VERSION = ZLS_VERSION
    ZLS_VERSION_ALT = ZLS_VERSION_ALT
    GO_VERSION = GO_VERSION
    RUST_VERSION = RUST_VERSION
    ENABLE_BROWSE = ENABLE_BROWSE
    PLAYWRIGHT_MCP_VERSION = PLAYWRIGHT_MCP_VERSION
  }
}

target "minimal" {
  inherits = ["_common"]
  target = "minimal"
  tags = ["${IMAGE}:${VERSION}", "${IMAGE}:minimal", "${IMAGE}:latest"]
}

target "webdev" {
  inherits = ["_common"]
  target = "webdev"
  tags = ["${IMAGE}:webdev", "${IMAGE}:webdev-${VERSION}"]
}

target "zig" {
  inherits = ["_common"]
  target = "zig"
  tags = ["${IMAGE}:zig", "${IMAGE}:zig-${VERSION}"]
}

target "go" {
  inherits = ["_common"]
  target = "go"
  tags = ["${IMAGE}:go", "${IMAGE}:go-${VERSION}"]
}

target "rust" {
  inherits = ["_common"]
  target = "rust"
  tags = ["${IMAGE}:rust", "${IMAGE}:rust-${VERSION}"]
}

target "full" {
  inherits = ["_common"]
  target = "full"
  args = { ENABLE_BROWSE = "1" }
  tags = ["${IMAGE}:full", "${IMAGE}:full-${VERSION}"]
}
