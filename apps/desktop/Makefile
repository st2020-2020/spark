.PHONY: frontend build test app-icon app-bundle
export MACOSX_DEPLOYMENT_TARGET := 13.0
mac_target := -mmacosx-version-min=$(MACOSX_DEPLOYMENT_TARGET)
export CGO_CFLAGS += $(mac_target)
export CGO_CXXFLAGS += $(mac_target)
BUILD_DIR ?= build
OUT := $(BUILD_DIR)/Spark.app
ICONSET := $(BUILD_DIR)/Spark.iconset
BRAND := ../../assets/brand
frontend:
	cd frontend && npm ci --no-audit --no-fund && npm run build

build: frontend
	mkdir -p "$(BUILD_DIR)"
	CGO_ENABLED=1 go build -ldflags="-extldflags=$(mac_target)" -tags production -o "$(BUILD_DIR)/Spark" .

test: frontend
	go test -race -ldflags="-extldflags=$(mac_target)" ./...

app-icon:
	mkdir -p "$(ICONSET)" "$(OUT)/Contents/Resources"
	set -e; for size in 16 32 128 256 512; do \
		icon="$(BRAND)/AppIcon.svg"; \
		if [ "$$size" -le 32 ]; then icon="$(BRAND)/SmallIcon.svg"; fi; \
		base="$(ICONSET)/icon_$${size}x$${size}"; \
		sips -s format png -z $$size $$size "$$icon" --out "$$base.png" >/dev/null; \
		double=$$((size * 2)); \
		sips -s format png -z $$double $$double "$$icon" --out "$$base@2x.png" >/dev/null; \
	done
	iconutil -c icns "$(ICONSET)" -o "$(OUT)/Contents/Resources/Spark.icns"

app-bundle: build app-icon
	mkdir -p "$(OUT)/Contents/MacOS"
	cp "$(BUILD_DIR)/Spark" "$(OUT)/Contents/MacOS/Spark"
	cp packaging/Info.plist "$(OUT)/Contents/Info.plist"
	codesign --force --sign - "$(OUT)"
