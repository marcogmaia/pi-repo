#include <string>

const char* shader() {
    return R"glsl(
uniform float t;
void main() {
    if (t > 0.0) {
        gl_FragColor = vec4(1.0);
    }
)glsl";
}

int afterRawString() {
    return 0;
}
