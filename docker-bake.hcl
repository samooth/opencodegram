# Build all flavors:
#   docker buildx bake -f docker-bake.hcl all
# Build and tag the default:
#   docker buildx bake -f docker-bake.hcl minimal   # also tags :latest

variable "OPENCODE_VERSION" { default = "2.4.5" }
variable "ZIG_VERSION" { default = "0.16.0" }
variable "ZLS_VERSION" { default = "0.16.0" }
variable "GO_VERSION" { default = "1.25.6" }
variable "RUST_VERSION" { default = "1.100.1" }
variable "ENABLE_BROWSE" { default = "0" }
variable "PLAYWRIGHT_MCP_VERSION" { default = "0.0.85" }

variable "IMAGE" { default = "opencodegram-opencode" }

group "default" { targets = ["minimal"] }
group "all" { targets = ["minimal", "webdev", "zig", "go", "rust", "full"] }

target "_common" {
  context = "."
  dockerfile = "Dockerfile.opencode"
  args = {
    OPENCODE_VERSION = OPENCODE_VERSION
    ZIG_VERSION = ZIG_VERSION
    ZLS_VERSION = ZLS_VERSION
    GO_VERSION = GO_VERSION
    RUST_VERSION = RUST_VERSION
    ENABLE_BROWSE = ENABLE_BROWSE
    PLAYWRIGHT_MCP_VERSION = PLAYWRIGHT_MCP_VERSION
  }
}

target "minimal" {
  inherits = ["_common"]
  target = "minimal"
  tags = ["${IMAGE}:minimal", "${IMAGE}:latest"]
}

target "webdev" {
  inherits = ["_common"]
  target = "webdev"
  tags = ["${IMAGE}:webdev"]
}

target "zig" {
  inherits = ["_common"]
  target = "zig"
  tags = ["${IMAGE}:zig"]
}

target "go" {
  inherits = ["_common"]
  target = "go"
  tags = ["${IMAGE}:go"]
}

target "rust" {
  inherits = ["_common"]
  target = "rust"
  tags = ["${IMAGE}:rust"]
}

target "full" {
  inherits = ["_common"]
  target = "full"
  args = { ENABLE_BROWSE = "1" }
  tags = ["${IMAGE}:full"]
}
