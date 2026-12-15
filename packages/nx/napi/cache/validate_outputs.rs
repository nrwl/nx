use crate::native::cache::validate_outputs;

#[napi]
pub fn validate_outputs(outputs: Vec<String>) -> anyhow::Result<()> {
    validate_outputs::validate_outputs(outputs)
}

#[napi]
pub fn get_transformable_outputs(outputs: Vec<String>) -> Vec<String> {
    validate_outputs::get_transformable_outputs(outputs)
}
